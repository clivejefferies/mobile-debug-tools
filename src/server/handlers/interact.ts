import { observeDeviceReadiness } from '../../observe/device-readiness.js'
import type { UiSelector as ExpectElementSelectorArg } from '../../contracts/selector.js'
import { markEvidenceVerification } from '../../observe/evidence.js'
import { withReadyWait } from '../../observe/readiness-service.js'
import { hasExpiredOperationBudget, isBudgetExpired, isBudgetNodeExpired, runWithBudget, type OperationBudget } from '../../utils/operation-budget.js'
import { withCapturedDevice } from '../../utils/resolve-device.js'
import { buildObservationTrace } from '../../interact/interaction-trace.js'
import { normalizeWaitAttempts } from '../../interact/waits/ui-wait-state.js'

import { ToolsInteract } from '../../interact/index.js'
import { recordObservationEvent, withObservationContext } from '../../observe/performance-metrics.js'
import {
  getBooleanArg,
  getNumberArg,
  getObjectArg,
  getStringArg,
  requireNumberArg,
  requireObjectArg,
  requireStringArg,
  ToolCallArgs,
  wrapResponse
} from '../common.js'
import type { PlatformArg, WaitForUiMatchArg, WaitForUiRetryArg } from './handler-types.js'

export async function handleWaitForScreenChange(args: ToolCallArgs) {
  const platform = getStringArg(args, 'platform') as PlatformArg | undefined
  const previousFingerprint = requireStringArg(args, 'previousFingerprint')
  const timeoutMs = getNumberArg(args, 'timeoutMs')
  const pollIntervalMs = getNumberArg(args, 'pollIntervalMs')
  const deviceId = getStringArg(args, 'deviceId')
  const res = await ToolsInteract.waitForScreenChangeHandler({ platform, previousFingerprint, timeoutMs, pollIntervalMs, deviceId })
  return wrapResponse(res)
}

export async function handleExpectScreen(args: ToolCallArgs) {
  const platform = getStringArg(args, 'platform') as PlatformArg | undefined
  const fingerprint = getStringArg(args, 'fingerprint')
  const screen = getStringArg(args, 'screen')
  const deviceId = getStringArg(args, 'deviceId')
  const res = await ToolsInteract.expectScreenHandler({ platform, fingerprint, screen, deviceId })
  return wrapResponse(res)
}

export async function handleExpectElementVisible(args: ToolCallArgs) {
  const selector = requireObjectArg<ExpectElementSelectorArg>(args, 'selector')
  const element_id = getStringArg(args, 'element_id')
  const timeout_ms = getNumberArg(args, 'timeout_ms')
  const poll_interval_ms = getNumberArg(args, 'poll_interval_ms')
  const platform = getStringArg(args, 'platform') as PlatformArg | undefined
  const deviceId = getStringArg(args, 'deviceId')
  const budgetMs = Math.max(1, timeout_ms ?? 5000)
  let handlerBudget: OperationBudget | undefined
  const res = await withCapturedDevice(async (capture) => {
    try {
      return await runWithBudget(budgetMs, budget => {
        handlerBudget = budget
        return ToolsInteract.expectElementVisibleHandler({ selector, element_id, timeout_ms, poll_interval_ms, platform, deviceId })
      }, 'wait_handler')
    } catch (error) {
      if (!isBudgetExpired(error) || hasExpiredOperationBudget() || !isBudgetNodeExpired(handlerBudget)) throw error
      const reason = 'UI observation did not complete within timeout'
      return { ...(capture.device ? { device: capture.device } : {}), success: false, selector, element_id: element_id ?? null, expected_condition: 'visible' as const,
        observed: { status: 'timeout', matched_count: 0, condition_satisfied: false, selected_index: null, last_matched_element: null },
        reason, failure_code: 'TIMEOUT' as const, retryable: true,
        trace: buildObservationTrace({ actionType: 'expect_element_visible', stage: 'verify', success: false, attempts: 1, metadata: { selector, element_id: element_id ?? null, status: 'timeout', reason } }) }
    }
  })
  return wrapResponse(res)
}

export async function handleExpectState(args: ToolCallArgs) {
  const selector = getObjectArg<ExpectElementSelectorArg>(args, 'selector')
  const element_id = getStringArg(args, 'element_id')
  const property = requireStringArg(args, 'property')
  const platform = getStringArg(args, 'platform') as PlatformArg | undefined
  const deviceId = getStringArg(args, 'deviceId')
  if (!selector && !element_id) {
    throw new Error('Missing selector or element_id argument')
  }
  if (!Object.prototype.hasOwnProperty.call(args, 'expected')) {
    throw new Error('Missing expected argument')
  }
  const expected = args.expected as boolean | number | string | Record<string, unknown>
  const res = await ToolsInteract.expectStateHandler({ selector: selector ?? undefined, element_id: element_id ?? undefined, property, expected, platform, deviceId })
  return wrapResponse(res)
}

export async function handleAdjustControl(args: ToolCallArgs) {
  const selector = getObjectArg<ExpectElementSelectorArg>(args, 'selector')
  const element_id = getStringArg(args, 'element_id')
  const property = getStringArg(args, 'property') ?? 'value'
  const targetValue = requireNumberArg(args, 'targetValue')
  const tolerance = getNumberArg(args, 'tolerance')
  const maxAttempts = getNumberArg(args, 'maxAttempts')
  const platform = getStringArg(args, 'platform') as PlatformArg | undefined
  const deviceId = getStringArg(args, 'deviceId')
  if ((!selector && !element_id) || (selector && element_id)) {
    throw new Error('Exactly one of selector or element_id argument is required')
  }
  const res = await ToolsInteract.adjustControlHandler({
    selector: selector ?? undefined,
    element_id: element_id ?? undefined,
    property,
    targetValue,
    tolerance,
    maxAttempts,
    platform,
    deviceId
  })
  res.device_readiness = await observeDeviceReadiness(res.device)
  markEvidenceVerification()
  return wrapResponse(res)
}

export async function handleWaitForUI(args: ToolCallArgs) {
  if (args.requireReady !== undefined && typeof args.requireReady !== 'boolean') throw new Error('INVALID_ARGUMENT: requireReady must be boolean')
  const selector = getObjectArg<ExpectElementSelectorArg>(args, 'selector')
  const condition = (getStringArg(args, 'condition') as 'exists' | 'not_exists' | 'visible' | 'clickable' | undefined) ?? 'exists'
  const timeout_ms = getNumberArg(args, 'timeout_ms') ?? 60000
  const poll_interval_ms = getNumberArg(args, 'poll_interval_ms') ?? 300
  const match = getObjectArg<WaitForUiMatchArg>(args, 'match')
  const retry = getObjectArg<WaitForUiRetryArg>(args, 'retry')
  const platform = getStringArg(args, 'platform') as PlatformArg | undefined
  const deviceId = getStringArg(args, 'deviceId')
  const execute = (targetPlatform = platform, targetId = deviceId) => ToolsInteract.waitForUIHandler({ selector, condition, timeout_ms, poll_interval_ms, match, retry, platform: targetPlatform, deviceId: targetId })
  if (args.requireReady === true) {
    const res = await withReadyWait({ platform, deviceId }, timeout_ms,
      device => execute(device.platform as PlatformArg, device.id), (code, elapsed, samples) => ({ status: 'timeout', error: { code, message: code === 'DEVICE_UNAVAILABLE' ? 'Readiness wait could not complete' : 'UI observation did not complete within timeout' }, metrics: { latency_ms: elapsed, poll_count: samples, attempts: samples ? 1 : 0 }, requested: { selector: selector ?? {}, condition, match: typeof match?.index === 'number' ? { index: match.index } : null }, observed: { matched_count: 0, condition_satisfied: false, selected_index: null, last_matched_element: null } }))
    return wrapResponse(res)
  }
  const maxAttempts = normalizeWaitAttempts(retry?.max_attempts)
  const backoffMs = retry?.backoff_ms ? Math.max(0, retry.backoff_ms) : 0
  const totalBudgetMs = Math.max(1, maxAttempts * timeout_ms + (maxAttempts - 1) * backoffMs)
  const started = Date.now()
  let handlerBudget: OperationBudget | undefined
  const res = await withCapturedDevice(async (capture) => {
    try { return await runWithBudget(totalBudgetMs, budget => { handlerBudget = budget; return execute() }, 'wait_handler') }
    catch (error) {
      if (!isBudgetExpired(error) || hasExpiredOperationBudget() || !isBudgetNodeExpired(handlerBudget)) throw error
      return { status: 'timeout', ...(capture.device ? { device: capture.device } : {}), error: { code: 'TIMEOUT', message: 'UI observation did not complete within timeout' },
        metrics: { latency_ms: Date.now() - started, poll_count: 1, attempts: maxAttempts },
        requested: { selector: selector ?? {}, condition, match: typeof match?.index === 'number' ? { index: match.index } : null },
        observed: { matched_count: 0, condition_satisfied: false, selected_index: null, last_matched_element: null } }
    }
  })
  return wrapResponse(res)
}

export async function handleWaitForUIChange(args: ToolCallArgs) {
  if (args.requireReady !== undefined && typeof args.requireReady !== 'boolean') throw new Error('INVALID_ARGUMENT: requireReady must be boolean')
  const platform = getStringArg(args, 'platform') as PlatformArg | undefined
  const deviceId = getStringArg(args, 'deviceId')
  const timeout_ms = getNumberArg(args, 'timeout_ms') ?? 60000
  const stability_window_ms = getNumberArg(args, 'stability_window_ms') ?? 300
  const expected_change = getStringArg(args, 'expected_change') as 'hierarchy_diff' | 'text_change' | 'state_change' | undefined
  const scope = getStringArg(args, 'scope') as 'screen' | 'subtree' | undefined
  const target = getStringArg(args, 'target')
  const execute = (targetPlatform = platform, targetId = deviceId) => ToolsInteract.waitForUIChangeHandler({ platform: targetPlatform, deviceId: targetId, timeout_ms, stability_window_ms, expected_change, scope, target })
  if (args.requireReady === true) {
    const res = await withReadyWait({ platform, deviceId }, timeout_ms,
      device => execute(device.platform as PlatformArg, device.id), (code, elapsed) => ({
        success: false, observed_change: null, snapshot_freshness_ms: null, timeout: true, elapsed_ms: elapsed,
        expected_change, loading_state: null, scope: scope === 'subtree' ? 'subtree' : 'screen', target: target ?? null,
        stability_state: 'transient', change_summary: null,
        reason: code === 'DEVICE_UNAVAILABLE' ? code : 'timeout',
        ...(code === 'DEVICE_UNAVAILABLE' ? { error: { code, message: 'Readiness wait could not complete' } } : {})
      }))
    return wrapResponse(res)
  }
  const budgetMs = Math.max(1, timeout_ms)
  const started = Date.now()
  let handlerBudget: OperationBudget | undefined
  const res = await withCapturedDevice(async (capture) => {
    try { return await runWithBudget(budgetMs, budget => { handlerBudget = budget; return execute() }, 'wait_handler') }
    catch (error) {
      if (!isBudgetExpired(error) || hasExpiredOperationBudget() || !isBudgetNodeExpired(handlerBudget)) throw error
      return { ...(capture.device ? { device: capture.device } : {}), success: false, observed_change: null, snapshot_freshness_ms: null, timeout: true,
        elapsed_ms: Date.now() - started, expected_change, loading_state: null, scope: scope === 'subtree' ? 'subtree' : 'screen',
        target: target ?? null, stability_state: 'transient', change_summary: null, reason: 'timeout' }
    }
  })
  return wrapResponse(res)
}

export async function handleFindElement(args: ToolCallArgs) {
  const query = requireStringArg(args, 'query')
  const exact = getBooleanArg(args, 'exact') ?? false
  const timeoutMs = getNumberArg(args, 'timeoutMs') ?? 3000
  const platform = getStringArg(args, 'platform') as PlatformArg | undefined
  const deviceId = getStringArg(args, 'deviceId')
  const targetStarted = performance.now()
  const res = await withObservationContext({ purpose: 'target' }, () => ToolsInteract.findElementHandler({ query, exact, timeoutMs, platform, deviceId }))
  recordObservationEvent({ target_resolution_ms: performance.now() - targetStarted, target_resolution_outcome: res.found ? 'found' : 'not_found', operation: 'find_element' })
  return wrapResponse(res)
}

