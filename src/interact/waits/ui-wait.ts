import { systemClock } from '../../runtime/clock.js'
import { benchmarkStage } from '../../utils/benchmark-metrics.js'
import type { DeviceInfo } from '../../types.js'
import type { UiTree } from '../observation.js'
import { hasExpiredOperationBudget, hasExpiredWaitHandlerBudget, hasFiniteBudget, isBudgetExpired, isBudgetNodeExpired, remainingBudget, runWithBudget, type OperationBudget } from '../../utils/operation-budget.js'
import { isAmbiguousDeviceError, withResolvedDevice } from '../../utils/resolve-device.js'
import { checkDebuggerGuard } from '../../debugger/guard.js'
import { observeReadinessWait, observeReadinessDeviceWait, isDeviceUnavailable } from '../../observe/readiness.js'
import { readinessDelay } from '../../observe/readiness-service.js'
import { matchingElements, evaluateCondition, collapseMatchedAncestors } from './ui-wait-condition.js'
import { createUIWait, normalizeWaitAttempts, validateUIWait, waitDevice, waitObserved, waitFailure, timeoutFailure,
  type UIWaitInput, type UIWaitDependencies, type UIWaitState, type UIWaitResult } from './ui-wait-state.js'

async function delay(s: UIWaitState, ms: number) {
  await benchmarkStage('poll_sleep_ms', () => s.clock === systemClock && hasFiniteBudget() ? readinessDelay(ms) : s.clock.sleep(ms))
}
function acceptObservation(s: UIWaitState, tree: UiTree, now: number): UIWaitResult | null {
  const age = typeof tree?.captured_at_ms === 'number' ? now - tree.captured_at_ms : null
  if (!(s.met && (age === null || age <= 500))) { s.stable = 0; return null }
  s.stable++
  if (s.stable < (s.args.singleObservation ? 1 : 2) || (s.tracker && !s.tracker.ready)) return null
  const device = waitDevice(s)
  return { status: 'success', ...(device ? { device } : {}), ...(s.args.singleObservation ? { _tree: tree } : {}), matched: s.count,
    element: s.element, metrics: { latency_ms: now - s.start, poll_count: s.polls, attempts: s.attempts }, requested: s.requested, observed: waitObserved(s, true) }
}
function inspectObservation(s: UIWaitState, tree: UiTree, deps: UIWaitDependencies): UIWaitResult | null {
  if (tree?.device) s.device = tree.device as DeviceInfo
  s.validSamples++
  const a = s.args, elements = tree && Array.isArray(tree.elements) ? tree.elements : []
  const matches = collapseMatchedAncestors(elements, matchingElements(elements, a.selector!), a.resolveTapTarget, a.actionMode)
  const device = waitDevice(s)
  if (a.rejectAmbiguous && matches.length > 1 && a.match?.index === undefined) return { status: 'timeout', ...(device ? { device } : {}), error: { code: 'AMBIGUOUS_TARGET' } }
  const index = typeof a.match?.index === 'number' ? a.match.index : undefined
  const condition = evaluateCondition(elements, matches, a.condition, index, a.resolveTapTarget, a.actionMode)
  const platform = tree?.device?.platform === 'ios' ? 'ios' : a.platform || 'android'
  const deviceId = tree?.device?.id || a.deviceId
  s.count = matches.length; s.met = condition.met
  s.element = condition.element ? deps.resolve(platform, deviceId, condition.element.el, condition.element.idx) : null
  return acceptObservation(s, tree, s.clock.now())
}
function pollError(s: UIWaitState, error: unknown) {
  s.stable = 0
  checkDebuggerGuard()
  if (!s.device && isAmbiguousDeviceError(error)) throw error
  if (isBudgetExpired(error) || (error instanceof Error && error.message === 'ACTION_TIMEOUT')) {
    throw error instanceof Error && error.message === 'ACTION_TIMEOUT' ? error : new Error('ACTION_TIMEOUT')
  }
  if (s.tracker && !String(error).includes('READINESS_')) s.tracker.unavailable()
  if (s.tracker && isDeviceUnavailable(error)) throw error
  if (!s.tracker) console.warn('waitForUI: poll error (non-fatal):', error instanceof Error ? error.message : String(error))
}
async function poll(s: UIWaitState, deps: UIWaitDependencies): Promise<UIWaitResult | null> {
  remainingBudget(); s.polls++
  try {
    const started = s.clock.now(), a = s.args
    await observeReadinessDeviceWait()
    if (s.tracker?.deviceReadiness.input_ready === false) return null
    const pinned = s.device && s.device.id && !['default', 'booted'].includes(s.device.id) ? s.device : null
    const tree = pinned
      ? await withResolvedDevice(pinned, () => deps.observe({ platform: pinned.platform as 'android' | 'ios', deviceId: pinned.id }))
      : await deps.observe({ platform: a.platform, deviceId: a.deviceId })
    if (tree?.device) s.device = tree.device as DeviceInfo
    observeReadinessWait(tree, started)
    if (a.resolveTapTarget && tree?.error && /ACTION_TIMEOUT|timed out/i.test(String(tree.error))) throw new Error('ACTION_TIMEOUT')
    if (tree?.error) throw new Error(String(tree.error))
    return inspectObservation(s, tree, deps)
  } catch (error) { pollError(s, error) }
  return null
}
function attemptBudgetExpired(error: unknown, attemptBudget?: OperationBudget) {
  return isBudgetExpired(error) && !hasExpiredOperationBudget() && (isBudgetNodeExpired(attemptBudget) || hasExpiredWaitHandlerBudget())
}
async function runSingleAttempt(s: UIWaitState, deps: UIWaitDependencies, interval: number): Promise<UIWaitResult | null> {
  const a = s.args, rawTimeout = a.timeout_ms ?? 0, deadline = s.clock.now() + rawTimeout
  const loop = async () => {
    while (s.clock.now() <= deadline || (a.singleAttempt && s.polls === 0)) {
      const result = await poll(s, deps)
      if (result) {
        if (!a.singleAttempt && s.clock.now() > deadline) break
        return result
      }
      if (a.singleAttempt) break
      await delay(s, interval || 50)
    }
    return null
  }
  if (!(s.clock === systemClock && !s.tracker && hasFiniteBudget()) || (rawTimeout <= 0 && a.singleObservation && a.singleAttempt)) return loop()
  const attemptMs = Math.max(1, rawTimeout)
  let attemptBudget: OperationBudget | undefined
  try { return await runWithBudget(attemptMs, budget => { attemptBudget = budget; return loop() }, 'wait_attempt') }
  catch (error) {
    if (!attemptBudgetExpired(error, attemptBudget)) throw error
    return null
  }
}
async function runAttempts(s: UIWaitState, deps: UIWaitDependencies): Promise<UIWaitResult | undefined> {
  const a = s.args
  const interval = Math.max(50, Math.min(a.poll_interval_ms || 300, 2000))
  const maximum = normalizeWaitAttempts(a.retry?.max_attempts)
  const backoff = a.retry && a.retry.backoff_ms ? Math.max(0, a.retry.backoff_ms) : 0
  while (s.attempts < maximum) {
    s.attempts++
    const result = await runSingleAttempt(s, deps, interval)
    if (result) return result
    if (s.attempts < maximum) { if (backoff > 0) await delay(s, backoff); continue }
    return timeoutFailure(s)
  }
}
function actionTimeoutError(error: unknown) {
  return error instanceof Error && error.message === 'ACTION_TIMEOUT' ? error : new Error('ACTION_TIMEOUT')
}
function handleWaitCatch(state: UIWaitState, error: unknown): UIWaitResult {
  checkDebuggerGuard()
  if (!state.device && isAmbiguousDeviceError(error)) throw error
  if (state.tracker && isDeviceUnavailable(error)) throw error
  if (isBudgetExpired(error)) {
    if (!hasExpiredOperationBudget() && (state.tracker || hasExpiredWaitHandlerBudget())) return timeoutFailure(state)
    throw actionTimeoutError(error)
  }
  return waitFailure(state, 'INTERNAL_ERROR', error instanceof Error ? error.message : String(error), waitObserved(state, false))
}
export async function waitForUI(input: UIWaitInput, deps: UIWaitDependencies) {
  const state = createUIWait(input, deps.clock)
  const invalid = validateUIWait(state)
  if (invalid) return invalid
  try { return await runAttempts(state, deps) }
  catch (error) { return handleWaitCatch(state, error) }
}
