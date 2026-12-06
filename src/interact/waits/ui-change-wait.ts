import { systemClock } from '../../runtime/clock.js'
import type { DeviceInfo, WaitForUIChangeResponse } from '../../types.js'
import type { ObserveUI, UiTree } from '../observation.js'
import type { ScopeTree } from '../targeting/target-scope.js'
import type { UiChangeScopeResult, UiChangeSignatureSet } from '../model.js'
import { hasExpiredOperationBudget, hasExpiredWaitHandlerBudget, hasFiniteBudget, isBudgetExpired, remainingBudget } from '../../utils/operation-budget.js'
import { currentResolvedDevice, isAmbiguousDeviceError, withResolvedDevice } from '../../utils/resolve-device.js'
import { checkDebuggerGuard } from '../../debugger/guard.js'
import { observeReadinessWait, observeReadinessDeviceWait, isDeviceUnavailable } from '../../observe/readiness.js'
import { readinessDelay } from '../../observe/readiness-service.js'
import { _buildUiChangeSignatures, _summarizeUiChangeDelta, _matchesUiChange, _uiChangeSignaturesEqual } from './ui-change-helpers.js'
import { createChangeWait, changeResult, type ChangeInput, type ChangeWait } from './ui-change-state.js'
export interface ChangeDependencies { clock?: import('../../runtime/clock.js').Clock; observe: ObserveUI; scope(tree: ScopeTree, scope: 'screen' | 'subtree', target: string | null): UiChangeScopeResult }
function scopeFailure(s: ChangeWait, tree: UiTree, scoped: UiChangeScopeResult): WaitForUIChangeResponse {
  s.scope = scoped.resolution
  const device = s.device ?? currentResolvedDevice()
  return { ...(device ? { device } : {}), success: false, observed_change: null, snapshot_revision: typeof tree?.snapshot_revision === 'number' ? tree.snapshot_revision : s.revision ?? undefined,
    snapshot_freshness_ms: typeof tree?.captured_at_ms === 'number' ? Math.max(0, s.clock.now() - tree.captured_at_ms) : s.age ?? null,
    timeout: true, elapsed_ms: s.clock.now() - s.start, expected_change: s.input.expected_change, loading_state: tree?.loading_state ?? s.loading ?? null,
    scope: scoped.resolution.scope, target: scoped.resolution.target, stability_state: 'transient', change_summary: s.summary, reason: scoped.error!.message, error: scoped.error }
}
function changed(s: ChangeWait, signatures: UiChangeSignatureSet) {
  const change = _matchesUiChange(s.input.expected_change, s.baseline!, signatures)
  if (!change) { s.candidate = null; s.change = null; s.since = null; return false }
  if (!s.candidate || !_uiChangeSignaturesEqual(s.candidate, signatures) || s.change !== change) {
    s.candidate = signatures; s.change = change; s.since = s.clock.now()
  }
  const stable = s.since === null ? 0 : s.clock.now() - s.since
  return (s.stability === 0 || stable >= s.stability) && (!s.tracker || s.tracker.ready)
}
async function observeChangeTree(s: ChangeWait, deps: ChangeDependencies) {
  const a = s.input
  const pinned = s.device && s.device.id && !['default', 'booted'].includes(s.device.id) ? s.device : null
  const tree = pinned
    ? await withResolvedDevice(pinned, () => deps.observe({ platform: pinned.platform as 'android' | 'ios', deviceId: pinned.id }))
    : await deps.observe({ platform: a.platform, deviceId: a.deviceId })
  if (tree?.device) s.device = tree.device as DeviceInfo
  return tree
}
function recordSnapshotState(s: ChangeWait, tree: UiTree, scoped: UiChangeScopeResult) {
  s.revision = typeof tree?.snapshot_revision === 'number' ? tree.snapshot_revision : s.revision
  s.loading = tree?.loading_state ?? s.loading
  s.age = typeof tree?.captured_at_ms === 'number' ? Math.max(0, s.clock.now() - tree.captured_at_ms) : s.age
  s.summary = s.baseline ? _summarizeUiChangeDelta(s.baselineScope?.elements ?? [], scoped.elements) : s.summary
  s.scope = scoped.resolution; s.baselineScope = s.baselineScope ?? scoped
}
async function sample(s: ChangeWait, deps: ChangeDependencies) {
  remainingBudget()
  const started = s.clock.now(), a = s.input
  await observeReadinessDeviceWait()
  if (s.tracker?.deviceReadiness.input_ready === false) {
    s.candidate = null; s.change = null; s.since = null
    return null
  }
  const tree = await observeChangeTree(s, deps)
  observeReadinessWait(tree, started)
  if (tree?.error) throw new Error(String(tree.error))
  const scoped = deps.scope(tree, a.scope, a.target)
  if (scoped.error) return scopeFailure(s, tree, scoped)
  const signatures = _buildUiChangeSignatures({ ...tree, elements: scoped.elements })
  recordSnapshotState(s, tree, scoped)
  if (!s.baseline) { s.baseline = signatures; s.baselineScope = scoped }
  else if (changed(s, signatures)) return changeResult(s, true, 'UI change observed')
  return null
}
function handleChangeError(state: ChangeWait, error: unknown): boolean {
  state.candidate = null; state.change = null; state.since = null
  checkDebuggerGuard()
  if (!state.device && isAmbiguousDeviceError(error)) throw error
  if (isBudgetExpired(error)) {
    if (hasExpiredOperationBudget() || (!state.tracker && !hasExpiredWaitHandlerBudget())) {
      throw error instanceof Error && error.message === 'ACTION_TIMEOUT' ? error : new Error('ACTION_TIMEOUT')
    }
    if (state.tracker) state.tracker.deadline()
    return true
  }
  if (state.tracker && !String(error).includes('READINESS_')) state.tracker.unavailable()
  if (state.tracker && isDeviceUnavailable(error)) throw error
  return false
}
function sleepBetweenSamples(state: ChangeWait) {
  return state.clock === systemClock && hasFiniteBudget() ? readinessDelay(300) : state.clock.sleep(300)
}
function finalizeSample(state: ChangeWait, result: WaitForUIChangeResponse | null): WaitForUIChangeResponse | 'expired' | null {
  if (!result) return null
  if (result.success && state.clock.now() - state.start > state.input.timeout_ms) {
    if (state.tracker) state.tracker.deadline()
    return 'expired'
  }
  return result
}
export async function waitForUIChange(input: ChangeInput, deps: ChangeDependencies): Promise<WaitForUIChangeResponse> {
  const state = createChangeWait(input, deps.clock)
  while (state.clock.now() - state.start < state.input.timeout_ms) {
    try {
      const outcome = finalizeSample(state, await sample(state, deps))
      if (outcome === 'expired') break
      if (outcome) return outcome
      await sleepBetweenSamples(state)
    } catch (error) {
      if (handleChangeError(state, error)) break
      const slept = await sleepBetweenSamples(state).then(() => true, delayError => !handleChangeError(state, delayError))
      if (!slept || (isBudgetExpired() && !hasExpiredOperationBudget())) break
    }
  }
  return changeResult(state, false, 'timeout')
}
