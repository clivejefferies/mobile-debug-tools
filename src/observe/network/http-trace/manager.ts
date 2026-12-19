import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import {
  HTTP_TRACE_INSTRUMENTATION_PREFIX,
  type GetHttpTraceInput,
  type HttpTraceCleanupReport,
  type HttpTraceFailureCode,
  type HttpTraceMode,
  type HttpTracePlatform,
  type StartHttpTraceInput
} from '../../../contracts/http-trace.js'
import { getAdbCmd } from '../../../utils/android/commands.js'
import { getXcrunCmd } from '../../../utils/ios/utils.js'
import { resolveActionWindow, type ActionRef } from '../../evidence.js'
import { isOpensslAvailable } from './ca.js'
import {
  buildGetTraceResult,
  buildStartSuccessResult,
  buildTraceRecord,
  cleanupTraceRecord,
  parsePidofOutput,
  waitForMatchingTraceEvent,
  waitForStreamSpawn,
  type HttpTraceManagerDeps,
  type StartHttpTraceResult,
  type TraceRecord
} from './lifecycle.js'
import { startEmbeddedHttpProxy } from './proxy.js'
import { parseInstrumentationLine } from './session.js'
import { buildSetupGuidance } from './setup.js'

export type { HttpTraceManagerDeps, StartHttpTraceResult } from './lifecycle.js'

const execFileAsync = promisify(execFile)
const MAX_RETAINED_STOPPED = 20
const PID_REFRESH_MIN_INTERVAL_MS = 1_000
const THREADTIME_PID_RE = /^\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d+\s+(\d+)\s+\d+\s+[VDIWEFA]\s+/

export function createDefaultHttpTraceDeps(
  resolveDevice: HttpTraceManagerDeps['resolveDevice']
): HttpTraceManagerDeps {
  return {
    resolveDevice,
    getAdbExecutable: () => getAdbCmd(),
    getXcrunExecutable: () => getXcrunCmd(),
    execAdb(args, deviceId, executable) {
      const cmd = executable ?? getAdbCmd()
      return execFileSync(cmd, ['-s', deviceId, ...args], { encoding: 'utf8', timeout: 15_000, stdio: 'pipe' }).trim()
    },
    async execAdbAsync(args, deviceId, executable, timeoutMs = 15_000) {
      const cmd = executable ?? getAdbCmd()
      const { stdout } = await execFileAsync(cmd, ['-s', deviceId, ...args], { encoding: 'utf8', timeout: timeoutMs })
      return stdout.trim()
    },
    execSimctl(args, executable) {
      const cmd = executable ?? getXcrunCmd()
      return execFileSync(cmd, ['simctl', ...args], { encoding: 'utf8', timeout: 20_000, stdio: 'pipe' }).trim()
    },
    resolveAndroidAppPids(deviceId, appId, executable) {
      try {
        const cmd = executable ?? getAdbCmd()
        const out = execFileSync(cmd, ['-s', deviceId, 'shell', 'pidof', appId], { encoding: 'utf8', timeout: 5_000, stdio: 'pipe' }).trim()
        return parsePidofOutput(out)
      } catch {
        return new Set<number>()
      }
    },
    async resolveAndroidAppPidsAsync(deviceId, appId, executable) {
      try {
        const cmd = executable ?? getAdbCmd()
        const { stdout } = await execFileAsync(cmd, ['-s', deviceId, 'shell', 'pidof', appId], { encoding: 'utf8', timeout: 4_000 })
        return parsePidofOutput(stdout)
      } catch {
        return new Set<number>()
      }
    },
    hasOpenssl: isOpensslAvailable,
    spawnStream(command, args) {
      return spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    },
    startProxy(session, options) {
      return startEmbeddedHttpProxy({
        session,
        caMode: options?.caMode,
        rotateCa: options?.rotateCa
      })
    },
    resolveActionRef: resolveActionWindow
  }
}

export class HttpTraceManager {
  private readonly records = new Map<string, TraceRecord>()
  private readonly pendingSessions = new Set<string>()
  private readonly pendingProxyDevices = new Set<string>()
  private readonly inFlightStarts = new Set<Promise<StartHttpTraceResult>>()
  private readonly inFlightStops = new Map<string, Promise<{
    success: boolean
    trace_id: string
    status: 'stopped' | 'not_found'
    event_count?: number
    dropped_events?: number
    tls_handshake_failures?: number
    cleanup?: HttpTraceCleanupReport
  }>>()
  private shuttingDown = false
  private readonly deps: HttpTraceManagerDeps

  constructor(deps: HttpTraceManagerDeps) {
    this.deps = deps
  }

  private fail(
    code: HttpTraceFailureCode,
    error: string,
    platform: HttpTracePlatform,
    mode: HttpTraceMode,
    cleanup?: HttpTraceCleanupReport
  ): StartHttpTraceResult {
    return {
      success: false,
      failure_code: code,
      error,
      ...(cleanup ? { cleanup } : {}),
      setup_guidance: buildSetupGuidance(platform, mode)
    }
  }

  private pruneStopped(): void {
    const removableIds = [...this.records.values()]
      .filter((r) => r.status === 'stopped' && !r.cleanupIncomplete)
      .map((r) => r.traceId)
    while (removableIds.length > MAX_RETAINED_STOPPED) {
      const oldest = removableIds.shift()
      if (oldest) this.records.delete(oldest)
    }
  }

  private hasActiveProxyConflict(platform: HttpTracePlatform, deviceId: string): TraceRecord | undefined {
    for (const rec of this.records.values()) {
      const holdsProxy = rec.status === 'active' || rec.cleanupIncomplete
      if (holdsProxy && rec.mode === 'proxy' && rec.platform === platform && rec.deviceId === deviceId) {
        return rec
      }
    }
    return undefined
  }

  private async checkAndroidLineOwnership(
    rec: TraceRecord,
    line: string,
    pidState: { knownPids: Set<number>; lastRefreshAtMs: number; inFlight: Promise<Set<number> | null> | null }
  ): Promise<boolean> {
    if (!rec.requestedAppId || (!this.deps.resolveAndroidAppPidsAsync && !this.deps.resolveAndroidAppPids)) return true
    const match = line.match(THREADTIME_PID_RE)
    if (!match) return true
    const linePid = Number(match[1])
    if (!Number.isInteger(linePid) || linePid <= 0) return false
    if (pidState.knownPids.has(linePid)) return true
    const now = Date.now()
    if (!pidState.inFlight && now - pidState.lastRefreshAtMs < PID_REFRESH_MIN_INTERVAL_MS) return false
    if (!pidState.inFlight) {
      pidState.lastRefreshAtMs = now
      pidState.inFlight = (this.deps.resolveAndroidAppPidsAsync
        ? this.deps.resolveAndroidAppPidsAsync(rec.deviceId, rec.requestedAppId, rec.adbCmd)
        : Promise.resolve(this.deps.resolveAndroidAppPids!(rec.deviceId, rec.requestedAppId, rec.adbCmd))
      ).finally(() => { pidState.inFlight = null })
    }
    const refreshed = await pidState.inFlight
    if (refreshed === null) return true
    pidState.knownPids = refreshed
    return pidState.knownPids.has(linePid)
  }

  private async attachInstrumentationStream(rec: TraceRecord, appId: string): Promise<StartHttpTraceResult | null> {
    const isAndroid = rec.platform === 'android'
    const cmd = isAndroid ? rec.adbCmd : rec.xcrunCmd
    const args = isAndroid
      ? ['-s', rec.deviceId, 'logcat', '-v', 'threadtime', '-T', '1', '-s', 'MCPHttp:I']
      : ['simctl', 'spawn', rec.deviceId, 'log', 'stream', '--style', 'syslog', '--predicate', `eventMessage CONTAINS "MCP_HTTP_INSTRUMENTATION" AND (subsystem == "${appId}" OR eventMessage CONTAINS "${appId}")`]

    const initialPids = isAndroid && this.deps.resolveAndroidAppPids
      ? (this.deps.resolveAndroidAppPids(rec.deviceId, appId, rec.adbCmd) ?? new Set<number>())
      : new Set<number>()
    const pidState: { knownPids: Set<number>; lastRefreshAtMs: number; inFlight: Promise<Set<number> | null> | null } = {
      knownPids: initialPids,
      lastRefreshAtMs: 0,
      inFlight: null
    }

    let proc: ChildProcess
    try {
      proc = this.deps.spawnStream(cmd, args)
    } catch (err) {
      return this.fail('START_FAILED', err instanceof Error ? err.message : String(err), rec.platform, rec.mode)
    }
    rec.streamProcess = proc
    proc.on('error', () => { rec.streamExited = true; rec.ingesting = false })
    proc.on('close', () => { if (rec.status === 'active') rec.streamExited = true })

    let buffer = ''
    proc.stdout?.on('data', (chunk: Buffer) => {
      if (!rec.ingesting) return
      buffer += chunk.toString('utf8')
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.includes(HTTP_TRACE_INSTRUMENTATION_PREFIX)) continue
        if (!isAndroid) {
          parseInstrumentationLine(line, rec.session, appId)
          continue
        }
        void this.checkAndroidLineOwnership(rec, line, pidState).then((owned) => {
          if (owned && rec.ingesting) parseInstrumentationLine(line, rec.session, appId)
        })
      }
    })

    try {
      await waitForStreamSpawn(proc)
      return null
    } catch (err) {
      const cleanup = await cleanupTraceRecord(rec, this.deps)
      return this.fail('START_FAILED', err instanceof Error ? err.message : String(err), rec.platform, rec.mode, cleanup)
    }
  }

  private async setupProxyTarget(rec: TraceRecord): Promise<StartHttpTraceResult | null> {
    if (!this.deps.hasOpenssl()) {
      return this.fail('OPENSSL_UNAVAILABLE', 'openssl binary is required for ephemeral CA generation', rec.platform, rec.mode)
    }
    try {
      if (rec.platform === 'android') {
        const currentProxy = this.deps.execAdb(['shell', 'settings', 'get', 'global', 'http_proxy'], rec.deviceId, rec.adbCmd)
        if (currentProxy !== 'null' && currentProxy !== '' && currentProxy !== ':0') {
          return this.fail('USER_PROXY_ACTIVE', `Refusing to overwrite existing Android http_proxy="${currentProxy}" on ${rec.deviceId}`, rec.platform, rec.mode)
        }
      }
      const proxy = await this.deps.startProxy(rec.session, { caMode: rec.caMode, rotateCa: rec.rotateCa })
      rec.proxy = proxy
      rec.proxyPort = proxy.port
      if (rec.platform === 'android') {
        const rechecked = this.deps.execAdb(['shell', 'settings', 'get', 'global', 'http_proxy'], rec.deviceId, rec.adbCmd)
        if (rechecked !== 'null' && rechecked !== '' && rechecked !== ':0') {
          const cleanup = await cleanupTraceRecord(rec, this.deps)
          return this.fail('USER_PROXY_ACTIVE', `Refusing to overwrite existing Android http_proxy="${rechecked}" on ${rec.deviceId}`, rec.platform, rec.mode, cleanup)
        }
        this.deps.execAdb(['reverse', '--no-rebind', `tcp:${proxy.port}`, `tcp:${proxy.port}`], rec.deviceId, rec.adbCmd)
        rec.reverseAdded = true
        this.deps.execAdb(['shell', 'settings', 'put', 'global', 'http_proxy', `127.0.0.1:${proxy.port}`], rec.deviceId, rec.adbCmd)
        rec.androidProxySet = true
      } else {
        this.deps.execSimctl(['keychain', rec.deviceId, 'add-root-cert', proxy.ca.certPath], rec.xcrunCmd)
      }
      return null
    } catch (err) {
      const cleanup = await cleanupTraceRecord(rec, this.deps)
      if (cleanup.warnings.length > 0) {
        rec.status = 'stopped'
        rec.cleanupIncomplete = true
        rec.lastCleanup = cleanup
        this.records.set(rec.traceId, rec)
      }
      return this.fail('START_FAILED', err instanceof Error ? err.message : String(err), rec.platform, rec.mode, cleanup)
    }
  }

  private checkStartConflicts(
    traceId: string,
    resolved: { id: string; platform: HttpTracePlatform; simulator: boolean },
    mode: HttpTraceMode
  ): StartHttpTraceResult | null {
    if (resolved.platform === 'ios' && !resolved.simulator) {
      return this.fail('UNSUPPORTED_PLATFORM', 'HTTP tracing (proxy and instrumentation) uses simctl and is unsupported on physical iOS devices.', resolved.platform, mode)
    }
    const existing = this.records.get(traceId)
    if (this.pendingSessions.has(traceId) || existing?.status === 'active' || existing?.cleanupIncomplete) {
      return this.fail('DUPLICATE_SESSION', `HTTP trace session "${traceId}" is already active or pending cleanup`, resolved.platform, mode)
    }
    const deviceKey = `${resolved.platform}:${resolved.id}`
    if (mode === 'proxy') {
      const conflict = this.hasActiveProxyConflict(resolved.platform, resolved.id)
      if (this.pendingProxyDevices.has(deviceKey) || conflict) {
        return this.fail('DEVICE_PROXY_CONFLICT', `Active or uncleaned proxy trace "${conflict?.traceId ?? 'pending'}" already owns ${deviceKey}`, resolved.platform, mode)
      }
    }
    return null
  }

  async start(input: StartHttpTraceInput): Promise<StartHttpTraceResult> {
    if (this.shuttingDown) {
      return this.fail('START_FAILED', 'HTTP trace manager is shutting down', input.platform, input.mode)
    }
    const startPromise = this.runStart(input)
    this.inFlightStarts.add(startPromise)
    try {
      return await startPromise
    } finally {
      this.inFlightStarts.delete(startPromise)
    }
  }

  private async runStart(input: StartHttpTraceInput): Promise<StartHttpTraceResult> {
    const resolved = await this.deps.resolveDevice(input.platform, input.deviceId, input.appId)
    const traceId = input.sessionId ?? randomUUID()
    const conflictErr = this.checkStartConflicts(traceId, resolved, input.mode)
    if (conflictErr) return conflictErr

    const deviceKey = `${resolved.platform}:${resolved.id}`
    this.pendingSessions.add(traceId)
    if (input.mode === 'proxy') this.pendingProxyDevices.add(deviceKey)
    try {
      const rec = buildTraceRecord(traceId, resolved, input, this.deps)
      const setupErr = input.mode === 'proxy'
        ? await this.setupProxyTarget(rec)
        : await this.attachInstrumentationStream(rec, input.appId!)
      if (setupErr) return setupErr

      this.records.set(traceId, rec)
      this.pruneStopped()
      const warnings: string[] = []
      if (rec.platform === 'android' && rec.mode === 'proxy' && input.appId && !input.restartApp) {
        const runningPids = this.deps.resolveAndroidAppPids?.(rec.deviceId, input.appId, rec.adbCmd)
        if (runningPids && runningPids.size > 0) {
          warnings.push(`Target app "${input.appId}" is already running; existing HTTP connection pools may bypass http_proxy until restarted (pass restartApp: true or call restart_app).`)
        }
      }
      return buildStartSuccessResult(rec, warnings)
    } finally {
      this.pendingSessions.delete(traceId)
      if (input.mode === 'proxy') this.pendingProxyDevices.delete(deviceKey)
    }
  }

  getActiveProxyPort(platform: HttpTracePlatform, deviceId?: string): number | null {
    for (const rec of this.records.values()) {
      if (rec.status !== 'active' || rec.mode !== 'proxy' || rec.platform !== platform || rec.proxyPort === null) continue
      if (!deviceId || deviceId === 'booted' || rec.deviceId === deviceId) return rec.proxyPort
    }
    return null
  }

  get(input: GetHttpTraceInput, actionRef?: ActionRef, waitedMs?: number) {
    const rec = this.records.get(input.sessionId)
    if (!rec) {
      return { success: false, trace_id: input.sessionId, status: 'not_found' as const, events: [] }
    }
    return buildGetTraceResult(rec, input, this.deps.resolveActionRef ?? resolveActionWindow, actionRef, waitedMs)
  }

  async getAsync(input: GetHttpTraceInput, actionRef?: ActionRef) {
    const waitForMs = input.waitForMs ?? 0
    const rec = this.records.get(input.sessionId)
    if (!rec || waitForMs <= 0) return this.get(input, actionRef)
    if (rec.status !== 'active' || !rec.ingesting) return this.get(input, actionRef, 0)
    const initial = this.get(input, actionRef, 0)
    if (initial.events.length > 0) return initial
    const waitedMs = await waitForMatchingTraceEvent(rec, input, waitForMs)
    return this.get(input, actionRef, waitedMs)
  }

  async stop(sessionId: string, adbTimeoutMs = 15_000) {
    const existingStop = this.inFlightStops.get(sessionId)
    if (existingStop) return existingStop
    const rec = this.records.get(sessionId)
    if (!rec) {
      return { success: false, trace_id: sessionId, status: 'not_found' as const }
    }
    const stopPromise = (async () => {
      const alreadyClean = rec.status === 'stopped' && !rec.cleanupIncomplete && rec.lastCleanup !== null
      const cleanup = alreadyClean ? rec.lastCleanup! : await cleanupTraceRecord(rec, this.deps, adbTimeoutMs)
      rec.status = 'stopped'
      rec.cleanupIncomplete = cleanup.warnings.length > 0
      rec.lastCleanup = cleanup
      const q = rec.session.query()
      this.pruneStopped()
      return {
        success: cleanup.warnings.length === 0,
        trace_id: rec.traceId,
        status: 'stopped' as const,
        event_count: q.eventCount,
        dropped_events: q.droppedEvents,
        tls_handshake_failures: q.tlsHandshakeFailures,
        cleanup
      }
    })()
    this.inFlightStops.set(sessionId, stopPromise)
    try {
      return await stopPromise
    } finally {
      this.inFlightStops.delete(sessionId)
    }
  }

  async shutdown(adbTimeoutMs = 4_000): Promise<Array<{ trace_id: string; warnings: string[] }>> {
    this.shuttingDown = true
    if (this.inFlightStarts.size > 0) {
      await Promise.allSettled([...this.inFlightStarts])
    }
    const incomplete: Array<{ trace_id: string; warnings: string[] }> = []
    for (const rec of this.records.values()) {
      if (rec.status !== 'active' && !rec.cleanupIncomplete) continue
      const result = await this.stop(rec.traceId, adbTimeoutMs)
      if (result.status === 'stopped' && result.cleanup && result.cleanup.warnings.length > 0) {
        incomplete.push({ trace_id: rec.traceId, warnings: result.cleanup.warnings })
      }
    }
    return incomplete
  }
}
