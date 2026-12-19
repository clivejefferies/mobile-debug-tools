

import { checkDebuggerGuard, withDebuggerGuard } from '../../debugger/guard.js'
import { DebuggerError } from '../../debugger/worker.js'
import { ToolsManage } from '../../manage/index.js'
import { ToolsObserve } from '../../observe/index.js'
import { validateDiagnosticLogsOptions } from '../../contracts/diagnostic-logs.js'
import {
  validateGetHttpTraceInput,
  validateStartHttpTraceInput,
  validateStopHttpTraceInput
} from '../../contracts/http-trace.js'
import { httpTraces, buildSetupGuidance } from '../../observe/network/http-trace/index.js'
import { bindEvidenceDevice, validateActionRef } from '../../observe/evidence.js'
import { benchmarkStage } from '../../utils/benchmark-metrics.js'
import { withObservationContext } from '../../observe/performance-metrics.js'
import {
  getBooleanArg,
  getNumberArg,
  getStringArg,
  requireStringArg,
  ToolCallArgs,
  wrapResponse
} from '../common.js'
import type { PlatformArg, ResponseMode } from './handler-types.js'

export async function handleGetLogs(args: ToolCallArgs) {
  const platform = requireStringArg(args, 'platform') as PlatformArg
  const appId = getStringArg(args, 'appId')
  const deviceId = getStringArg(args, 'deviceId')
  const pid = getNumberArg(args, 'pid')
  const tag = getStringArg(args, 'tag')
  const level = getStringArg(args, 'level')
  const contains = getStringArg(args, 'contains')
  const since_seconds = getNumberArg(args, 'since_seconds')
  const limit = getNumberArg(args, 'limit')
  const lines = getNumberArg(args, 'lines')
  const diagnosticOptions = validateDiagnosticLogsOptions({
    diagnosticMode: args.diagnosticMode,
    includeCategories: args.includeCategories,
    maxDiagnosticEntries: args.maxDiagnosticEntries
  })
  const res = await ToolsObserve.getLogsHandler({
    platform, appId, deviceId, pid, tag, level, contains, since_seconds, limit, lines,
    diagnosticMode: diagnosticOptions.diagnosticMode,
    includeCategories: args.includeCategories,
    maxDiagnosticEntries: args.maxDiagnosticEntries
  })
  const filtered = !!(pid || tag || level || contains || since_seconds || appId)
  if (diagnosticOptions.diagnosticMode) {
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            device: res.device,
            result: {
              count: res.logCount,
              filtered,
              diagnosticMode: true,
              source: res.source,
              meta: res.meta || {},
              ...(res.diagnostic ? { diagnostic: res.diagnostic } : {}),
              ...(res.error ? { error: res.error } : {})
            }
          }, null, 2)
        }
      ]
    }
  }
  return {
    content: [
      { type: 'text' as const, text: JSON.stringify({ device: res.device, result: { count: res.logCount, filtered, crashLines: (res.crashLines || []), source: res.source, meta: res.meta || {} } }, null, 2) },
      { type: 'text' as const, text: JSON.stringify({ logs: res.logs }, null, 2) }
    ]
  }
}

export async function handleCaptureScreenshot(args: ToolCallArgs) {
  const platform = requireStringArg(args, 'platform') as PlatformArg
  const deviceId = getStringArg(args, 'deviceId')
  const started = performance.now()
  const res = await benchmarkStage('screenshot_capture_ms', () => ToolsObserve.captureScreenshotHandler({ platform, deviceId }))
  const screenshotMs = performance.now() - started
  const mime = res.screenshot_mime || 'image/png'
  const content: Array<{ type: 'text' | 'image'; text?: string; data?: string; mimeType?: string }> = [
    { type: 'text', text: JSON.stringify({ device: res.device, result: { resolution: res.resolution, mimeType: mime }, timing: { total_ms: screenshotMs, screenshot_ms: screenshotMs } }, null, 2) },
    { type: 'image', data: res.screenshot, mimeType: mime }
  ]
  if (res.screenshot_fallback) {
    content.push({ type: 'text', text: JSON.stringify({ note: 'JPEG fallback included for compatibility', mimeType: res.screenshot_fallback_mime || 'image/jpeg' }) })
    content.push({ type: 'image', data: res.screenshot_fallback, mimeType: res.screenshot_fallback_mime || 'image/jpeg' })
  }
  return { content }
}

export async function handleCaptureDebugSnapshot(args: ToolCallArgs) {
  const reason = getStringArg(args, 'reason')
  const includeLogs = getBooleanArg(args, 'includeLogs')
  const logLines = getNumberArg(args, 'logLines')
  const platform = getStringArg(args, 'platform') as PlatformArg | undefined
  const appId = getStringArg(args, 'appId')
  const deviceId = getStringArg(args, 'deviceId')
  const sessionId = getStringArg(args, 'sessionId')
  const includeScreenshot = getBooleanArg(args, 'includeScreenshot')
  const res = await ToolsObserve.captureDebugSnapshotHandler({ reason, includeLogs, includeScreenshot, logLines, platform, appId, deviceId, sessionId })
  return wrapResponse(res)
}

export async function handleGetUITree(args: ToolCallArgs) {
  const platform = requireStringArg(args, 'platform') as PlatformArg
  const deviceId = getStringArg(args, 'deviceId')
  const responseMode = (getStringArg(args, 'responseMode') as ResponseMode | undefined) ?? 'debug'
  const sinceSnapshotRevision = getNumberArg(args, 'sinceSnapshotRevision')
  const metricsStepId = process.env.MOBILE_DEBUG_MCP_UI_TREE_METRICS === '1' ? getStringArg(args, '_metricsStepId') : undefined
  const res = await withObservationContext({ stepId: metricsStepId, purpose: metricsStepId?.includes('post-response') ? 'assertion' : 'debug' }, () =>
    ToolsObserve.getUITreeHandler({ platform, deviceId, responseMode, sinceSnapshotRevision }))
  return wrapResponse(res)
}

export async function handleGetCurrentScreen(args: ToolCallArgs) {
  const deviceId = getStringArg(args, 'deviceId')
  const res = await ToolsObserve.getCurrentScreenHandler({ deviceId })
  return wrapResponse(res)
}

export async function handleGetScreenFingerprint(args: ToolCallArgs) {
  const platform = getStringArg(args, 'platform') as PlatformArg | undefined
  const deviceId = getStringArg(args, 'deviceId')
  const res = await ToolsObserve.getScreenFingerprintHandler({ platform, deviceId })
  return wrapResponse(res)
}

export async function handleStartLogStream(args: ToolCallArgs) {
  const platform = (getStringArg(args, 'platform') as PlatformArg | undefined) ?? 'android'
  const packageName = requireStringArg(args, 'packageName')
  const level = (getStringArg(args, 'level') as 'error' | 'warn' | 'info' | 'debug' | undefined) ?? 'error'
  const sessionId = getStringArg(args, 'sessionId')
  const deviceId = getStringArg(args, 'deviceId')
  const res = await ToolsObserve.startLogStreamHandler({ platform, packageName, level, sessionId, deviceId })
  return wrapResponse(res)
}

export async function handleReadLogStream(args: ToolCallArgs) {
  const platform = getStringArg(args, 'platform') as PlatformArg | undefined
  const sessionId = getStringArg(args, 'sessionId')
  const limit = getNumberArg(args, 'limit')
  const since = getStringArg(args, 'since')
  const res = await ToolsObserve.readLogStreamHandler({ platform, sessionId, limit, since })
  return wrapResponse(res)
}

export async function handleStopLogStream(args: ToolCallArgs) {
  const platform = getStringArg(args, 'platform') as PlatformArg | undefined
  const sessionId = getStringArg(args, 'sessionId')
  const res = await ToolsObserve.stopLogStreamHandler({ platform, sessionId })
  return wrapResponse(res)
}

async function restartAppAfterHttpTraceStart(
  platform: 'android' | 'ios',
  appId: string,
  res: Awaited<ReturnType<typeof httpTraces.start>>
) {
  const deviceId = res.device!.id
  try {
    const restartRes = await withDebuggerGuard(platform, deviceId, async () => {
      checkDebuggerGuard()
      return ToolsManage.restartAppHandler({ platform, appId, deviceId })
    })
    const ok = Boolean(restartRes.appRestarted)
    res.app_restarted = ok
    if (restartRes.terminatedBeforeRestart === false) {
      const termMsg = restartRes.terminateError ?? 'app termination before relaunch was not confirmed'
      res.warnings = [...(res.warnings ?? []), `Termination before restart was not confirmed for "${appId}": ${termMsg}`]
    }
    if (!ok) {
      const msg = restartRes.error ?? 'restart_app did not confirm app restart'
      res.warnings = [...(res.warnings ?? []), `Failed to restart "${appId}" after starting HTTP trace: ${msg}`]
    }
    return res
  } catch (err) {
    if (err instanceof DebuggerError && err.code === 'DEBUGGER_PAUSED') {
      const stopped = res.trace_id ? await httpTraces.stop(res.trace_id) : null
      return {
        success: false,
        failure_code: 'DEBUGGER_PAUSED' as const,
        error: `DEBUGGER_PAUSED: cannot restart "${appId}" while target device is paused in an active debugger session`,
        ...(stopped?.cleanup ? { cleanup: stopped.cleanup } : {}),
        setup_guidance: res.setup_guidance
      }
    }
    res.app_restarted = false
    const msg = err instanceof Error ? err.message : String(err)
    res.warnings = [...(res.warnings ?? []), `Failed to restart "${appId}" after starting HTTP trace: ${msg}`]
    return res
  }
}

export async function handleStartHttpTrace(args: ToolCallArgs) {
  let input
  try {
    input = validateStartHttpTraceInput(args)
  } catch (error) {
    const platform = args.platform === 'ios' ? 'ios' : 'android'
    const mode = args.mode === 'instrumentation' ? 'instrumentation' : 'proxy'
    return wrapResponse({
      success: false,
      failure_code: 'INVALID_ARGUMENT',
      error: error instanceof Error ? error.message : String(error),
      setup_guidance: buildSetupGuidance(platform, mode)
    })
  }
  const res = await httpTraces.start(input)
  if (res.success && input.restartApp && input.appId && res.device) {
    return wrapResponse(await restartAppAfterHttpTraceStart(input.platform, input.appId, res))
  }
  return wrapResponse(res)
}

export async function handleGetHttpTrace(args: ToolCallArgs) {
  const input = validateGetHttpTraceInput(args)
  const actionRef = validateActionRef(args.actionRef)
  const res = await httpTraces.getAsync(input, actionRef)
  if ('device' in res && res.device) bindEvidenceDevice(res.device)
  return wrapResponse(res)
}

export async function handleStopHttpTrace(args: ToolCallArgs) {
  const input = validateStopHttpTraceInput(args)
  const res = await httpTraces.stop(input.sessionId)
  return wrapResponse(res)
}

