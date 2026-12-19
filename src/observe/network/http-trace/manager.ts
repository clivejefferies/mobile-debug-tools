import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type {
  GetHttpTraceInput,
  HttpAttributionMode,
  HttpTraceCleanupReport,
  HttpTraceFailureCode,
  HttpTraceMode,
  HttpTracePlatform,
  HttpTraceSetupGuidance,
  StartHttpTraceInput
} from '../../../contracts/http-trace.js'
import { getAdbCmd } from '../../../utils/android/commands.js'
import { getXcrunCmd } from '../../../utils/ios/utils.js'
import { resolveActionWindow, type ActionRef, type EvidenceDevice } from '../../evidence.js'
import { isOpensslAvailable } from './ca.js'
import { startEmbeddedHttpProxy, type EmbeddedHttpProxy } from './proxy.js'
import { HttpTraceSession, parseInstrumentationLine } from './session.js'
import { buildSetupGuidance, buildTraceLimitations } from './setup.js'

interface TraceRecord {
  traceId: string
  platform: HttpTracePlatform
  deviceId: string
  simulator: boolean
  mode: HttpTraceMode
  attribution: HttpAttributionMode
  requestedAppId: string | null
  session: HttpTraceSession
  status: 'active' | 'stopped'
  streamExited: boolean
  ingesting: boolean
  cleanupIncomplete: boolean
  adbCmd: string
  xcrunCmd: string
  proxy: EmbeddedHttpProxy | null
  proxyPort: number | null
  reverseAdded: boolean
  androidProxySet: boolean
  streamProcess: ChildProcess | null
  lastCleanup: HttpTraceCleanupReport | null
}

export interface HttpTraceManagerDeps {
  resolveDevice(platform: HttpTracePlatform, deviceId?: string, appId?: string): Promise<{ id: string; platform: HttpTracePlatform; simulator: boolean }>
  getAdbExecutable(): string
  getXcrunExecutable(): string
  execAdb(args: string[], deviceId: string, executable?: string): string
  execSimctl(args: string[], executable?: string): string
  resolveAndroidAppPids?(deviceId: string, appId: string, executable?: string): Set<number> | null
  hasOpenssl(): boolean
  spawnStream(command: string, args: string[]): ChildProcess
  startProxy(session: HttpTraceSession): Promise<EmbeddedHttpProxy>
  resolveActionRef?(ref: ActionRef, device: EvidenceDevice): ReturnType<typeof resolveActionWindow>
}

export interface StartHttpTraceResult {
  success: boolean
  failure_code?: HttpTraceFailureCode
  error?: string
  trace_id?: string
  status?: 'active'
  mode?: HttpTraceMode
  attribution?: HttpAttributionMode
  device?: { platform: HttpTracePlatform; id: string }
  proxy?: { host: '127.0.0.1'; port: number; env_var: 'MCP_HTTP_PROXY' } | null
  ca?: { cert_path: string; spki_sha256_base64: string; valid_until_iso: string; key_destroyed_on_stop: true } | null
  cleanup?: HttpTraceCleanupReport
  setup_guidance: HttpTraceSetupGuidance
  limitations?: string[]
}

const MAX_RETAINED_STOPPED = 20
const THREADTIME_PID_RE = /^\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d+\s+(\d+)\s+\d+\s+[VDIWEFA]\s+/

function parsePidofOutput(output: string): Set<number> {
  const pids = new Set<number>()
  for (const token of output.trim().split(/\s+/)) {
    const num = Number(token)
    if (Number.isInteger(num) && num > 0) pids.add(num)
  }
  return pids
}

function waitForStreamSpawn(proc: ChildProcess, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve, reject) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      reject(new Error('Timed out waiting for instrumentation log stream to spawn'))
    }, timeoutMs)
    proc.once('spawn', () => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve()
    })
    proc.once('error', (err) => {
      if (done) return
      done = true
      clearTimeout(timer)
      reject(err)
    })
  })
}

function terminateChildProcess(proc: ChildProcess): Promise<boolean> {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true)
  return new Promise((resolve) => {
    let finished = false
    const done = (ok: boolean) => {
      if (finished) return
      finished = true
      clearTimeout(termTimer)
      clearTimeout(killTimer)
      resolve(ok)
    }
    proc.once('close', () => done(true))
    proc.once('exit', () => done(true))
    const sent = proc.kill('SIGTERM')
    if (!sent && proc.exitCode === null) {
      done(false)
      return
    }
    const termTimer = setTimeout(() => {
      try { proc.kill('SIGKILL') } catch { /* ignore */ }
    }, 1_500)
    const killTimer = setTimeout(() => done(false), 2_200)
  })
}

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
    hasOpenssl: isOpensslAvailable,
    spawnStream(command, args) {
      return spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    },
    startProxy(session) {
      return startEmbeddedHttpProxy({ session })
    },
    resolveActionRef: resolveActionWindow
  }
}

function buildStartSuccessResult(rec: TraceRecord): StartHttpTraceResult {
  return {
    success: true,
    trace_id: rec.traceId,
    status: 'active',
    mode: rec.mode,
    attribution: rec.attribution,
    device: { platform: rec.platform, id: rec.deviceId },
    proxy: rec.proxyPort !== null ? { host: '127.0.0.1', port: rec.proxyPort, env_var: 'MCP_HTTP_PROXY' } : null,
    ca: rec.proxy ? {
      cert_path: rec.proxy.ca.certPath,
      spki_sha256_base64: rec.proxy.ca.spkiSha256Base64,
      valid_until_iso: rec.proxy.ca.validUntilIso,
      key_destroyed_on_stop: true
    } : null,
    setup_guidance: buildSetupGuidance(rec.platform, rec.mode, rec.proxy?.ca.certPath, rec.proxyPort),
    limitations: buildTraceLimitations(rec.platform, rec.mode)
  }
}

function buildTraceRecord(
  traceId: string,
  resolved: { id: string; platform: HttpTracePlatform; simulator: boolean },
  input: StartHttpTraceInput,
  deps: HttpTraceManagerDeps
): TraceRecord {
  const attribution: HttpAttributionMode = input.mode === 'instrumentation'
    ? 'app_instrumentation'
    : resolved.platform === 'android' ? 'device_proxy_unattributed' : 'app_scoped_proxy'
  const session = new HttpTraceSession({
    sessionId: traceId, platform: resolved.platform, deviceId: resolved.id, attribution,
    appId: input.appId ?? null, includeHeaders: input.includeHeaders, includeBodies: input.includeBodies,
    maxHeaders: input.maxHeaders, maxBodyBytes: input.maxBodyBytes, maxEvents: input.maxEvents
  })
  return {
    traceId, platform: resolved.platform, deviceId: resolved.id, simulator: resolved.simulator,
    mode: input.mode, attribution, requestedAppId: input.appId ?? null, session,
    status: 'active', streamExited: false, ingesting: true, cleanupIncomplete: false,
    adbCmd: deps.getAdbExecutable(), xcrunCmd: deps.getXcrunExecutable(),
    proxy: null, proxyPort: null, reverseAdded: false, androidProxySet: false,
    streamProcess: null, lastCleanup: null
  }
}

async function cleanupTraceRecord(rec: TraceRecord, deps: HttpTraceManagerDeps): Promise<HttpTraceCleanupReport> {
  rec.ingesting = false
  const warnings: string[] = []
  let proxyRestored = rec.platform !== 'android' || !rec.androidProxySet
  let reverseRemoved = !rec.reverseAdded
  let caDestroyed = !rec.proxy
  let streamStopped = !rec.streamProcess

  if (rec.androidProxySet) {
    try {
      deps.execAdb(['shell', 'settings', 'put', 'global', 'http_proxy', ':0'], rec.deviceId, rec.adbCmd)
      rec.androidProxySet = false
      proxyRestored = true
    } catch (err) {
      warnings.push(`Failed to restore Android http_proxy: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (rec.reverseAdded && rec.proxyPort !== null) {
    try {
      deps.execAdb(['reverse', '--remove', `tcp:${rec.proxyPort}`], rec.deviceId, rec.adbCmd)
      rec.reverseAdded = false
      reverseRemoved = true
    } catch (err) {
      warnings.push(`Failed to remove adb reverse port ${rec.proxyPort}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (rec.proxy) {
    try {
      await rec.proxy.close()
      caDestroyed = rec.proxy.ca.isDestroyed()
      rec.proxy = null
    } catch (err) {
      warnings.push(`Failed to close proxy: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (rec.streamProcess) {
    const exited = await terminateChildProcess(rec.streamProcess)
    if (exited) { rec.streamProcess = null; streamStopped = true }
    else warnings.push('Instrumentation log stream process did not exit within cleanup timeout')
  }
  return { proxy_restored: proxyRestored, reverse_removed: reverseRemoved, ca_destroyed: caDestroyed, stream_stopped: streamStopped, warnings }
}

function attachActionRefStatus(rec: TraceRecord, actionRef: ActionRef, resolver: typeof resolveActionWindow) {
  const resolvedRef = resolver(actionRef, { platform: rec.platform, id: rec.deviceId })
  if (resolvedRef.status === 'explicit' && resolvedRef.startedAtMs !== null && resolvedRef.endedAtMs !== null) {
    rec.session.associateActionWindow(resolvedRef.sessionId, resolvedRef.actionId, resolvedRef.startedAtMs, resolvedRef.endedAtMs)
    return {
      status: 'explicit' as const, sessionId: actionRef.sessionId, actionId: actionRef.actionId,
      event_time_comparable: false as const, causality_note: 'Temporal association does not prove causal ownership.'
    }
  }
  return {
    status: 'unavailable' as const,
    reason: resolvedRef.status === 'unavailable' ? resolvedRef.reason : 'DISPATCH_WINDOW_UNAVAILABLE',
    sessionId: actionRef.sessionId, actionId: actionRef.actionId,
    event_time_comparable: false as const, causality_note: 'Temporal association does not prove causal ownership.'
  }
}

export class HttpTraceManager {
  private readonly records = new Map<string, TraceRecord>()
  private readonly pendingSessions = new Set<string>()
  private readonly pendingProxyDevices = new Set<string>()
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

  private isAndroidLineOwnedByApp(rec: TraceRecord, line: string, knownPids: Set<number>): boolean {
    if (!rec.requestedAppId || !this.deps.resolveAndroidAppPids) return true
    const match = line.match(THREADTIME_PID_RE)
    if (!match) return true
    const linePid = Number(match[1])
    if (!Number.isInteger(linePid) || linePid <= 0) return false
    if (knownPids.has(linePid)) return true
    const refreshed = this.deps.resolveAndroidAppPids(rec.deviceId, rec.requestedAppId, rec.adbCmd)
    if (refreshed === null) return true
    knownPids.clear()
    for (const p of refreshed) knownPids.add(p)
    return knownPids.has(linePid)
  }

  private async attachInstrumentationStream(rec: TraceRecord, appId: string): Promise<StartHttpTraceResult | null> {
    const isAndroid = rec.platform === 'android'
    const cmd = isAndroid ? rec.adbCmd : rec.xcrunCmd
    const args = isAndroid
      ? ['-s', rec.deviceId, 'logcat', '-v', 'threadtime', '-T', '1', '-s', 'MCPHttp:I']
      : ['simctl', 'spawn', rec.deviceId, 'log', 'stream', '--style', 'syslog', '--predicate', `eventMessage CONTAINS "MCP_HTTP_INSTRUMENTATION" AND (subsystem == "${appId}" OR eventMessage CONTAINS "${appId}")`]

    const knownPids = isAndroid && this.deps.resolveAndroidAppPids
      ? (this.deps.resolveAndroidAppPids(rec.deviceId, appId, rec.adbCmd) ?? new Set<number>())
      : new Set<number>()

    let proc: ChildProcess
    try {
      proc = this.deps.spawnStream(cmd, args)
    } catch (err) {
      return this.fail('START_FAILED', err instanceof Error ? err.message : String(err), rec.platform, rec.mode)
    }
    rec.streamProcess = proc
    proc.on('error', () => {
      rec.streamExited = true
      rec.ingesting = false
    })
    proc.on('close', () => {
      if (rec.status === 'active') rec.streamExited = true
    })

    let buffer = ''
    proc.stdout?.on('data', (chunk: Buffer) => {
      if (!rec.ingesting) return
      buffer += chunk.toString('utf8')
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (isAndroid && !this.isAndroidLineOwnedByApp(rec, line, knownPids)) continue
        parseInstrumentationLine(line, rec.session, appId)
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
          return this.fail(
            'USER_PROXY_ACTIVE',
            `Refusing to overwrite existing Android http_proxy="${currentProxy}" on ${rec.deviceId}`,
            rec.platform,
            rec.mode
          )
        }
      }
      const proxy = await this.deps.startProxy(rec.session)
      rec.proxy = proxy
      rec.proxyPort = proxy.port
      if (rec.platform === 'android') {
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
      return buildStartSuccessResult(rec)
    } finally {
      this.pendingSessions.delete(traceId)
      if (input.mode === 'proxy') this.pendingProxyDevices.delete(deviceKey)
    }
  }

  get(input: GetHttpTraceInput, actionRef?: ActionRef) {
    const rec = this.records.get(input.sessionId)
    if (!rec) {
      return { success: false, trace_id: input.sessionId, status: 'not_found' as const, events: [] }
    }
    const actionRefStatus = actionRef ? attachActionRefStatus(rec, actionRef, this.deps.resolveActionRef ?? resolveActionWindow) : null
    const q = rec.session.query({
      limit: input.limit, urlContains: input.urlContains, method: input.method, statusClass: input.statusClass
    })
    const hint = q.tlsHandshakeFailures > 0 && rec.mode === 'proxy'
      ? {
          code: 'MANUAL_CA_TRUST_REQUIRED_OR_PINNING' as const,
          message: 'One or more TLS handshakes failed. Verify debug CA trust (@raw/mcp_debug_ca / user CA) or switch to mode="instrumentation" for pinned endpoints.'
        }
      : null
    return {
      success: true, trace_id: rec.traceId, status: rec.status,
      ...(rec.streamExited ? { stream_exited: true } : {}),
      mode: rec.mode, attribution: rec.attribution,
      device: { platform: rec.platform, id: rec.deviceId },
      event_count: q.eventCount, dropped_events: q.droppedEvents, max_events: q.maxEvents,
      truncated: q.truncated, tls_handshake_failures: q.tlsHandshakeFailures,
      ...(hint ? { diagnostic_hint: hint } : {}),
      ...(actionRefStatus ? { action_ref: actionRefStatus } : {}),
      events: q.events
    }
  }

  async stop(sessionId: string) {
    const rec = this.records.get(sessionId)
    if (!rec) {
      return { success: false, trace_id: sessionId, status: 'not_found' as const }
    }
    const alreadyClean = rec.status === 'stopped' && !rec.cleanupIncomplete && rec.lastCleanup !== null
    const cleanup = alreadyClean ? rec.lastCleanup! : await cleanupTraceRecord(rec, this.deps)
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
  }

  async shutdown(): Promise<Array<{ trace_id: string; warnings: string[] }>> {
    const incomplete: Array<{ trace_id: string; warnings: string[] }> = []
    for (const rec of this.records.values()) {
      if (rec.status !== 'active' && !rec.cleanupIncomplete) continue
      const result = await this.stop(rec.traceId)
      if (result.status === 'stopped' && result.cleanup.warnings.length > 0) {
        incomplete.push({ trace_id: rec.traceId, warnings: result.cleanup.warnings })
      }
    }
    return incomplete
  }
}
