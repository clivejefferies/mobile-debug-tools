import type { ChildProcess } from 'node:child_process'
import type {
  HttpAttributionMode,
  HttpTraceCleanupReport,
  HttpTraceMode,
  HttpTracePlatform,
  HttpTraceSetupGuidance,
  StartHttpTraceInput
} from '../../../contracts/http-trace.js'
import type { ActionRef, EvidenceDevice, resolveActionWindow } from '../../evidence.js'
import type { EmbeddedHttpProxy } from './proxy.js'
import { HttpTraceSession } from './session.js'
import { buildSetupGuidance, buildTraceLimitations } from './setup.js'

export interface TraceRecord {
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
  execAdbAsync?(args: string[], deviceId: string, executable?: string, timeoutMs?: number): Promise<string>
  execSimctl(args: string[], executable?: string): string
  resolveAndroidAppPids?(deviceId: string, appId: string, executable?: string): Set<number> | null
  resolveAndroidAppPidsAsync?(deviceId: string, appId: string, executable?: string): Promise<Set<number> | null>
  hasOpenssl(): boolean
  spawnStream(command: string, args: string[]): ChildProcess
  startProxy(session: HttpTraceSession): Promise<EmbeddedHttpProxy>
  resolveActionRef?(ref: ActionRef, device: EvidenceDevice): ReturnType<typeof resolveActionWindow>
}

export interface StartHttpTraceResult {
  success: boolean
  failure_code?: import('../../../contracts/http-trace.js').HttpTraceFailureCode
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

export function parsePidofOutput(output: string): Set<number> {
  const pids = new Set<number>()
  for (const token of output.trim().split(/\s+/)) {
    const num = Number(token)
    if (Number.isInteger(num) && num > 0) pids.add(num)
  }
  return pids
}

export function waitForStreamSpawn(proc: ChildProcess, timeoutMs = 5_000): Promise<void> {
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

export function terminateChildProcess(proc: ChildProcess): Promise<boolean> {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true)
  return new Promise((resolve) => {
    let finished = false
    let termTimer: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const onExit = () => done(true)
    const done = (ok: boolean) => {
      if (finished) return
      finished = true
      if (termTimer !== undefined) clearTimeout(termTimer)
      if (killTimer !== undefined) clearTimeout(killTimer)
      proc.off('close', onExit)
      proc.off('exit', onExit)
      resolve(ok)
    }
    proc.once('close', onExit)
    proc.once('exit', onExit)
    const sent = proc.kill('SIGTERM')
    if (!sent && proc.exitCode === null) {
      done(false)
      return
    }
    termTimer = setTimeout(() => {
      try { proc.kill('SIGKILL') } catch { /* ignore */ }
    }, 1_500)
    killTimer = setTimeout(() => done(false), 2_200)
  })
}

export function buildStartSuccessResult(rec: TraceRecord): StartHttpTraceResult {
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

export function buildTraceRecord(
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

async function runAdbCleanup(
  deps: HttpTraceManagerDeps,
  args: string[],
  deviceId: string,
  executable: string,
  timeoutMs: number
): Promise<string> {
  if (deps.execAdbAsync) return deps.execAdbAsync(args, deviceId, executable, timeoutMs)
  return deps.execAdb(args, deviceId, executable)
}

export async function cleanupTraceRecord(
  rec: TraceRecord,
  deps: HttpTraceManagerDeps,
  adbTimeoutMs = 15_000
): Promise<HttpTraceCleanupReport> {
  rec.ingesting = false
  const warnings: string[] = []
  let proxyRestored = rec.platform !== 'android' || !rec.androidProxySet
  let reverseRemoved = !rec.reverseAdded
  let caDestroyed = !rec.proxy
  let streamStopped = !rec.streamProcess

  if (rec.androidProxySet) {
    try {
      const current = await runAdbCleanup(deps, ['shell', 'settings', 'get', 'global', 'http_proxy'], rec.deviceId, rec.adbCmd, adbTimeoutMs)
      const expected = rec.proxyPort !== null ? `127.0.0.1:${rec.proxyPort}` : null
      if (expected !== null && current === expected) {
        await runAdbCleanup(deps, ['shell', 'settings', 'put', 'global', 'http_proxy', ':0'], rec.deviceId, rec.adbCmd, adbTimeoutMs)
      }
      rec.androidProxySet = false
      proxyRestored = true
    } catch (err) {
      warnings.push(`Failed to restore Android http_proxy: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (rec.reverseAdded && rec.proxyPort !== null) {
    try {
      await runAdbCleanup(deps, ['reverse', '--remove', `tcp:${rec.proxyPort}`], rec.deviceId, rec.adbCmd, adbTimeoutMs)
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
      if (caDestroyed) {
        rec.proxy = null
      } else {
        warnings.push('Ephemeral CA directory could not be removed; retained for cleanup retry')
      }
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

export function attachActionRefStatus(rec: TraceRecord, actionRef: ActionRef, resolver: typeof resolveActionWindow) {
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
