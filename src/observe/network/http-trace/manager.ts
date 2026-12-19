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
  session: HttpTraceSession
  status: 'active' | 'stopped'
  proxy: EmbeddedHttpProxy | null
  proxyPort: number | null
  reverseAdded: boolean
  androidProxySet: boolean
  streamProcess: ChildProcess | null
  lastCleanup: HttpTraceCleanupReport | null
}

export interface HttpTraceManagerDeps {
  resolveDevice(platform: HttpTracePlatform, deviceId?: string, appId?: string): Promise<{ id: string; platform: HttpTracePlatform; simulator: boolean }>
  execAdb(args: string[], deviceId: string): string
  execSimctl(args: string[]): string
  hasOpenssl(): boolean
  spawnStream(command: string, args: string[]): ChildProcess
  startProxy(session: HttpTraceSession): Promise<EmbeddedHttpProxy>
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
  setup_guidance: HttpTraceSetupGuidance
  limitations?: string[]
}

const MAX_RETAINED_STOPPED = 20

export function createDefaultHttpTraceDeps(
  resolveDevice: HttpTraceManagerDeps['resolveDevice']
): HttpTraceManagerDeps {
  return {
    resolveDevice,
    execAdb(args, deviceId) {
      return execFileSync('adb', ['-s', deviceId, ...args], { encoding: 'utf8', timeout: 15_000, stdio: 'pipe' }).trim()
    },
    execSimctl(args) {
      return execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8', timeout: 20_000, stdio: 'pipe' }).trim()
    },
    hasOpenssl: isOpensslAvailable,
    spawnStream(command, args) {
      return spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    },
    startProxy(session) {
      return startEmbeddedHttpProxy({ session })
    }
  }
}

export class HttpTraceManager {
  private readonly records = new Map<string, TraceRecord>()
  private readonly deps: HttpTraceManagerDeps

  constructor(deps: HttpTraceManagerDeps) {
    this.deps = deps
  }

  private fail(
    code: HttpTraceFailureCode,
    error: string,
    platform: HttpTracePlatform,
    mode: HttpTraceMode
  ): StartHttpTraceResult {
    return {
      success: false,
      failure_code: code,
      error,
      setup_guidance: buildSetupGuidance(platform, mode)
    }
  }

  private pruneStopped(): void {
    const stoppedIds = [...this.records.values()]
      .filter((r) => r.status === 'stopped')
      .map((r) => r.traceId)
    while (stoppedIds.length > MAX_RETAINED_STOPPED) {
      const oldest = stoppedIds.shift()
      if (oldest) this.records.delete(oldest)
    }
  }

  private hasActiveProxyConflict(platform: HttpTracePlatform, deviceId: string): TraceRecord | undefined {
    for (const rec of this.records.values()) {
      if (rec.status === 'active' && rec.mode === 'proxy' && rec.platform === platform && rec.deviceId === deviceId) {
        return rec
      }
    }
    return undefined
  }

  private attachInstrumentationStream(rec: TraceRecord, appId: string): void {
    const isAndroid = rec.platform === 'android'
    const cmd = isAndroid ? 'adb' : 'xcrun'
    const args = isAndroid
      ? ['-s', rec.deviceId, 'logcat', '-T', '1', '-s', 'MCPHttp:I']
      : ['simctl', 'spawn', rec.deviceId, 'log', 'stream', '--style', 'syslog', '--predicate', `eventMessage CONTAINS "MCP_HTTP_INSTRUMENTATION" AND (subsystem == "${appId}" OR eventMessage CONTAINS "${appId}")`]
    const proc = this.deps.spawnStream(cmd, args)
    rec.streamProcess = proc
    let buffer = ''
    proc.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        parseInstrumentationLine(line, rec.session)
      }
    })
  }

  private async setupProxyTarget(rec: TraceRecord): Promise<StartHttpTraceResult | null> {
    if (!this.deps.hasOpenssl()) {
      return this.fail('OPENSSL_UNAVAILABLE', 'openssl binary is required for ephemeral CA generation', rec.platform, rec.mode)
    }
    if (rec.platform === 'android') {
      const currentProxy = this.deps.execAdb(['shell', 'settings', 'get', 'global', 'http_proxy'], rec.deviceId)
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
    try {
      if (rec.platform === 'android') {
        this.deps.execAdb(['reverse', `tcp:${proxy.port}`, `tcp:${proxy.port}`], rec.deviceId)
        rec.reverseAdded = true
        this.deps.execAdb(['shell', 'settings', 'put', 'global', 'http_proxy', `127.0.0.1:${proxy.port}`], rec.deviceId)
        rec.androidProxySet = true
      } else {
        this.deps.execSimctl(['keychain', rec.deviceId, 'add-root-cert', proxy.ca.certPath])
      }
      return null
    } catch (err) {
      await this.cleanupRecord(rec)
      return this.fail('START_FAILED', err instanceof Error ? err.message : String(err), rec.platform, rec.mode)
    }
  }

  async start(input: StartHttpTraceInput): Promise<StartHttpTraceResult> {
    const resolved = await this.deps.resolveDevice(input.platform, input.deviceId, input.appId)
    if (input.mode === 'proxy' && resolved.platform === 'ios' && !resolved.simulator) {
      return this.fail(
        'UNSUPPORTED_PLATFORM',
        'Proxy automation uses simctl keychain and is unsupported on physical iOS devices.',
        resolved.platform,
        input.mode
      )
    }
    const traceId = input.sessionId ?? randomUUID()
    if (this.records.get(traceId)?.status === 'active') {
      return this.fail('DUPLICATE_SESSION', `HTTP trace session "${traceId}" is already active`, resolved.platform, input.mode)
    }
    if (input.mode === 'proxy') {
      const conflict = this.hasActiveProxyConflict(resolved.platform, resolved.id)
      if (conflict) {
        return this.fail(
          'DEVICE_PROXY_CONFLICT',
          `Active proxy trace "${conflict.traceId}" already owns ${resolved.platform}:${resolved.id}`,
          resolved.platform,
          input.mode
        )
      }
    }

    const attribution: HttpAttributionMode = input.mode === 'instrumentation'
      ? 'app_instrumentation'
      : resolved.platform === 'android' ? 'device_proxy_unattributed' : 'app_scoped_proxy'
    const session = new HttpTraceSession({
      sessionId: traceId,
      platform: resolved.platform,
      deviceId: resolved.id,
      attribution,
      appId: input.appId ?? null,
      includeHeaders: input.includeHeaders,
      includeBodies: input.includeBodies,
      maxHeaders: input.maxHeaders,
      maxBodyBytes: input.maxBodyBytes,
      maxEvents: input.maxEvents
    })
    const rec: TraceRecord = {
      traceId, platform: resolved.platform, deviceId: resolved.id, simulator: resolved.simulator,
      mode: input.mode, attribution, session, status: 'active',
      proxy: null, proxyPort: null, reverseAdded: false, androidProxySet: false,
      streamProcess: null, lastCleanup: null
    }

    if (input.mode === 'proxy') {
      const errResult = await this.setupProxyTarget(rec)
      if (errResult) return errResult
    } else if (input.appId) {
      this.attachInstrumentationStream(rec, input.appId)
    }

    this.records.set(traceId, rec)
    this.pruneStopped()
    return {
      success: true,
      trace_id: traceId,
      status: 'active',
      mode: input.mode,
      attribution,
      device: { platform: resolved.platform, id: resolved.id },
      proxy: rec.proxyPort !== null ? { host: '127.0.0.1', port: rec.proxyPort, env_var: 'MCP_HTTP_PROXY' } : null,
      ca: rec.proxy
        ? {
            cert_path: rec.proxy.ca.certPath,
            spki_sha256_base64: rec.proxy.ca.spkiSha256Base64,
            valid_until_iso: rec.proxy.ca.validUntilIso,
            key_destroyed_on_stop: true
          }
        : null,
      setup_guidance: buildSetupGuidance(resolved.platform, input.mode, rec.proxy?.ca.certPath, rec.proxyPort),
      limitations: buildTraceLimitations(resolved.platform, input.mode)
    }
  }

  get(input: GetHttpTraceInput, actionRef?: { sessionId: string; actionId: string }) {
    const rec = this.records.get(input.sessionId)
    if (!rec) {
      return { success: false, trace_id: input.sessionId, status: 'not_found' as const, events: [] }
    }
    const q = rec.session.query({
      limit: input.limit,
      urlContains: input.urlContains,
      method: input.method,
      statusClass: input.statusClass
    })
    const hint = q.tlsHandshakeFailures > 0 && rec.mode === 'proxy'
      ? {
          code: 'MANUAL_CA_TRUST_REQUIRED_OR_PINNING' as const,
          message: 'One or more TLS handshakes failed. Verify debug CA trust (@raw/mcp_debug_ca / user CA) or switch to mode="instrumentation" for pinned endpoints.'
        }
      : null
    return {
      success: true,
      trace_id: rec.traceId,
      status: rec.status,
      mode: rec.mode,
      attribution: rec.attribution,
      device: { platform: rec.platform, id: rec.deviceId },
      event_count: q.eventCount,
      dropped_events: q.droppedEvents,
      max_events: q.maxEvents,
      truncated: q.truncated,
      tls_handshake_failures: q.tlsHandshakeFailures,
      ...(hint ? { diagnostic_hint: hint } : {}),
      ...(actionRef ? { requested_action_ref: { ...actionRef, event_time_comparable: false, causality_note: 'Temporal association does not prove causal ownership.' } } : {}),
      events: q.events
    }
  }

  private async cleanupRecord(rec: TraceRecord): Promise<HttpTraceCleanupReport> {
    const warnings: string[] = []
    let proxyRestored = rec.platform !== 'android' || !rec.androidProxySet
    let reverseRemoved = !rec.reverseAdded
    let caDestroyed = !rec.proxy
    let streamStopped = !rec.streamProcess

    if (rec.androidProxySet) {
      try {
        this.deps.execAdb(['shell', 'settings', 'put', 'global', 'http_proxy', ':0'], rec.deviceId)
        rec.androidProxySet = false
        proxyRestored = true
      } catch (err) {
        warnings.push(`Failed to restore Android http_proxy: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (rec.reverseAdded && rec.proxyPort !== null) {
      try {
        this.deps.execAdb(['reverse', '--remove', `tcp:${rec.proxyPort}`], rec.deviceId)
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
      try {
        rec.streamProcess.kill('SIGTERM')
        rec.streamProcess = null
        streamStopped = true
      } catch (err) {
        warnings.push(`Failed to stop instrumentation log stream: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return { proxy_restored: proxyRestored, reverse_removed: reverseRemoved, ca_destroyed: caDestroyed, stream_stopped: streamStopped, warnings }
  }

  async stop(sessionId: string) {
    const rec = this.records.get(sessionId)
    if (!rec) {
      return { success: false, trace_id: sessionId, status: 'not_found' as const }
    }
    const cleanup = rec.status === 'stopped' && rec.lastCleanup
      ? rec.lastCleanup
      : await this.cleanupRecord(rec)
    rec.status = 'stopped'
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
      if (rec.status !== 'active') continue
      const result = await this.stop(rec.traceId)
      if (result.status === 'stopped' && result.cleanup.warnings.length > 0) {
        incomplete.push({ trace_id: rec.traceId, warnings: result.cleanup.warnings })
      }
    }
    return incomplete
  }
}
