import type { UiTree } from '../observation.js'
import type { UiElement } from '../model.js'
import type { ExpectStateResponse } from '../../types.js'
import { _findBestStateMatch } from '../targeting/element-helpers.js'
import { compareReadableState } from './state-comparison.js'
import { createStateAssertion, recordState, stabilizeState, stateSuccess, stateFailure,
  type StateInput, type StateDependencies, type StateAssertion } from './state-assertion-context.js'

function matchState(s: StateAssertion, tree: UiTree, deps: StateDependencies) {
  const elements = Array.isArray(tree?.elements) ? tree.elements : []
  const platform = tree?.device?.platform === 'ios' ? 'ios' : s.input.platform || 'android'
  const deviceId = tree?.device?.id || s.input.deviceId
  const age = typeof tree?.captured_at_ms === 'number' ? s.clock.now() - tree.captured_at_ms : null
  let matched: { el: UiElement; idx: number } | null = null
  let matchedCount = 0
  let resolveReason: 'first_match' | 'control_preferred_over_wrapper' = 'first_match'
  if (s.input.element_id) {
    const handle = deps.getHandle(s.input.element_id)
    if (handle) {
      const current = deps.currentHandle(elements, platform, deviceId, handle)
      if (current) { matched = { el: current.el, idx: current.index }; matchedCount = 1 }
    }
  }
  if (!matched && s.input.selector) {
    const best = _findBestStateMatch(elements, s.input.selector, s.input.property)
    if (best) {
      matched = { el: best.el, idx: best.idx }
      matchedCount = best.matchedCount
      resolveReason = best.reason
    }
  }
  return { matched, matchedCount, resolveReason, platform, deviceId, age }
}
function retryResolution(s: StateAssertion, matched: boolean, age: number | null) {
  s.reason = matched ? 'stale snapshot' : 'element not found'
  s.failure = matched ? 'UNKNOWN' : 'ELEMENT_NOT_FOUND'; s.stable = 0
  recordState(s, 'resolve', 'retry', { selector: s.input.selector ?? null, element_id: s.id, matched, reason: s.reason, attempt: s.attempts })
  stabilizeState(s, 'retry', age, s.reason)
}
async function sample(s: StateAssertion, deps: StateDependencies): Promise<ExpectStateResponse | null> {
  s.attempts++
  const tree = await deps.observe({ platform: s.input.platform, deviceId: s.input.deviceId })
  const { matched, matchedCount, resolveReason, platform, deviceId, age } = matchState(s, tree, deps)
  if (!matched) { retryResolution(s, false, age); return null }
  const element = deps.target(platform, deviceId, matched)
  s.id = element.elementId; s.element = { ...element, state: matched.el.state ?? null }
  if (age !== null && age > s.stale) { retryResolution(s, true, age); return null }
  if (!s.resolveRecorded) {
    recordState(s, 'resolve', 'success', { selector: s.input.selector ?? null, element_id: s.id, matched: true, matched_count: matchedCount, selection_reason: resolveReason, reason: 'element resolved' })
    s.resolveRecorded = true
  }
  const comparison = compareReadableState(s.input.property, s.input.expected, matched.el.state ?? null)
  if (comparison.success) {
    s.stable++; s.value = comparison.observedValue; s.raw = comparison.rawValue
    s.reason = 'state did not stabilize within window'; s.failure = 'UNKNOWN'
    stabilizeState(s, 'success', age, comparison.reason)
    recordState(s, 'verify', 'success', { property: s.input.property, expected: s.input.expected, observed_value: comparison.observedValue, reason: comparison.reason })
    if (s.stable >= s.stableTarget) return stateSuccess(s, comparison, age)
  } else {
    s.stable = 0; s.reason = comparison.reason || s.reason; s.failure = 'UNKNOWN'
    stabilizeState(s, 'retry', age, s.reason)
    recordState(s, 'verify', 'retry', { property: s.input.property, expected: s.input.expected, observed_value: comparison.observedValue, reason: s.reason })
    s.value = comparison.observedValue; s.raw = comparison.rawValue
  }
  return null
}
export async function expectState(input: StateInput, deps: StateDependencies): Promise<ExpectStateResponse> {
  const state = createStateAssertion(input, deps.clock)
  while (state.clock.now() <= state.deadline) {
    const result = await sample(state, deps)
    if (result) return result
    await state.clock.sleep(state.delay)
  }
  return stateFailure(state)
}
