import assert from 'node:assert/strict'
import type { Clock } from '../../../src/runtime/clock.js'
import type { UiTree } from '../../../src/interact/observation.js'
import { findElement } from '../../../src/interact/targeting/find-element.js'
import { waitForUI } from '../../../src/interact/waits/ui-wait.js'
import { expectState } from '../../../src/interact/assertions/state-assertion.js'
import { _resolvedTargetFromElement, _resolveActionableAncestor } from '../../../src/interact/targeting/element-helpers.js'

function fakeClock(): Clock {
  let now = 1000
  return { now: () => now, sleep: async ms => { now += ms } }
}

const resolveTarget = (
  _platform: string,
  _device: string | undefined,
  element: NonNullable<UiTree['elements']>[number],
  index: number
) => _resolvedTargetFromElement(`el_${index}`, element, index)

// AC-1: findElement climbs past enabled/focusable non-clickable wrappers to the clickable parent
{
  const clock = fakeClock()
  const tree: UiTree = {
    captured_at_ms: clock.now(),
    elements: [
      { resourceId: 'btn_submit', type: 'android.widget.Button', clickable: true, enabled: true, visible: true, bounds: [10, 100, 310, 180] },
      { parentId: 0, type: 'android.widget.LinearLayout', clickable: false, enabled: true, focusable: true, visible: true, bounds: [20, 110, 300, 170] },
      { parentId: 1, text: 'Submit', type: 'android.widget.TextView', clickable: false, enabled: true, focusable: true, visible: true, bounds: [40, 120, 280, 160] }
    ]
  }
  const result = await findElement({ query: 'Submit', exact: true, timeoutMs: 200 }, async () => tree, clock)
  assert.equal(result.found, true)
  assert.equal(result.element?.resourceId, 'btn_submit')
  assert.equal(result.element?.clickable, true)
  assert.equal(result.resolution?.reason, 'clickable_parent_preferred')
}

// AC-2: waitForUI/tap_element climbs past focusable non-clickable label to clickable parent, and rejects non-clickable focusable container
{
  const clock = fakeClock()
  const tree: UiTree = {
    captured_at_ms: clock.now(),
    elements: [
      { resourceId: 'btn_save', type: 'android.widget.Button', clickable: true, enabled: true, visible: true, bounds: [10, 200, 310, 280] },
      { parentId: 0, text: 'Save', type: 'android.widget.TextView', clickable: false, enabled: true, focusable: true, visible: true, bounds: [40, 220, 280, 260] },
      { text: 'FocusableOnly', type: 'android.widget.LinearLayout', clickable: false, enabled: true, focusable: true, visible: true, bounds: [10, 300, 310, 380] }
    ]
  }
  const tapRes = await waitForUI(
    { selector: { text: 'Save' }, condition: 'clickable', resolveTapTarget: true, singleObservation: true, singleAttempt: true, timeout_ms: 200 },
    { clock, observe: async () => tree, resolve: resolveTarget }
  )
  assert.equal(tapRes?.status, 'success')
  assert.equal(tapRes?.element?.resource_id, 'btn_save')

  const focusableOnly = await waitForUI(
    { selector: { text: 'FocusableOnly' }, condition: 'clickable', resolveTapTarget: true, singleObservation: true, singleAttempt: true, timeout_ms: 100 },
    { clock, observe: async () => tree, resolve: resolveTarget }
  )
  assert.equal(focusableOnly?.status, 'timeout')
}

// AC-3: expectState prefers inner disabled button over outer enabled wrapper sharing selector
{
  const clock = fakeClock()
  const tree = (): UiTree => ({
    captured_at_ms: clock.now(),
    elements: [
      {
        type: 'android.view.ViewGroup',
        contentDescription: 'Submit',
        clickable: false,
        enabled: true,
        visible: true,
        bounds: [0, 0, 500, 200],
        role: 'container',
        semantic: { is_clickable: false, is_container: true },
        state: { enabled: true }
      },
      {
        parentId: 0,
        type: 'android.widget.Button',
        contentDescription: 'Submit',
        resourceId: 'btn_submit',
        clickable: false,
        enabled: false,
        visible: true,
        bounds: [40, 40, 460, 160],
        role: 'button',
        semantic: { is_clickable: false, is_container: false },
        state: { enabled: false }
      }
    ]
  })
  const result = await expectState(
    { selector: { accessibility_id: 'Submit' }, property: 'enabled', expected: false, timeout_ms: 300, poll_interval_ms: 50 },
    {
      clock,
      observe: async () => tree(),
      getHandle: () => undefined,
      currentHandle: () => null,
      target: (_p, _d, match) => resolveTarget('android', undefined, match.el, match.idx)
    }
  )
  assert.equal(result.success, true)
  assert.equal(result.observed_state?.value, false)
  assert.equal(result.element?.resource_id, 'btn_submit')
  const resolveStep = result.trace.steps.find(step => step.stage === 'resolve' && step.result === 'success')
  assert.equal(resolveStep?.metadata?.matched_count, 2)
  assert.equal(resolveStep?.metadata?.selection_reason, 'control_preferred_over_wrapper')
}

// AC-4: iOS semantic tap actionability still resolves as tap-actionable ancestor
{
  const elements = [
    { id: 'ios_btn', clickable: false, semantic: { is_clickable: true, supported_actions: ['tap'] }, bounds: [0, 0, 100, 44] },
    { parentId: 'ios_btn', text: 'Continue', bounds: [10, 10, 90, 34] }
  ]
  assert.deepEqual(_resolveActionableAncestor(elements, { el: elements[1], idx: 1 }), { el: elements[0], idx: 0 })
}

// AC-5: expectState default stabilization window accommodates >1s Android tree reads, and preserves observed value on timeout
{
  const clock = fakeClock()
  const result = await expectState(
    { selector: { text: 'Internet' }, property: 'enabled', expected: true },
    {
      clock,
      observe: async () => {
        await clock.sleep(1500)
        return { captured_at_ms: clock.now(), elements: [{ text: 'Internet', enabled: true, state: { enabled: true } }] }
      },
      getHandle: () => undefined,
      currentHandle: () => null,
      target: (_p, _d, match) => resolveTarget('android', undefined, match.el, match.idx)
    }
  )
  assert.equal(result.success, true)
  assert.equal(result.observed_state?.value, true)

  const timedOut = await expectState(
    { selector: { text: 'Internet' }, property: 'enabled', expected: true, stabilization_window_ms: 500, exact_budget: true },
    {
      clock: fakeClock(),
      observe: async () => ({ captured_at_ms: 1000, elements: [{ text: 'Internet', enabled: true, state: { enabled: true } }] }),
      getHandle: () => undefined,
      currentHandle: () => null,
      target: (_p, _d, match) => resolveTarget('android', undefined, match.el, match.idx)
    }
  )
  // Note: 0ms observe completes both samples within 500ms; test 1-sample timeout with slow observe:
  const slowClock = fakeClock()
  const oneSampleTimeout = await expectState(
    { selector: { text: 'Internet' }, property: 'enabled', expected: true, stabilization_window_ms: 500, exact_budget: true },
    {
      clock: slowClock,
      observe: async () => {
        await slowClock.sleep(600)
        return { captured_at_ms: slowClock.now(), elements: [{ text: 'Internet', enabled: true, state: { enabled: true } }] }
      },
      getHandle: () => undefined,
      currentHandle: () => null,
      target: (_p, _d, match) => resolveTarget('android', undefined, match.el, match.idx)
    }
  )
  assert.equal(timedOut.success, true)
  assert.equal(oneSampleTimeout.success, false)
  assert.equal(oneSampleTimeout.failure_code, 'UNKNOWN')
  assert.equal(oneSampleTimeout.reason, 'state did not stabilize within window')
  assert.equal(oneSampleTimeout.observed_state?.value, true)
}

// AC-6: resolveTapTarget collapses child label into matching clickable parent without false AMBIGUOUS_TARGET
{
  const clock = fakeClock()
  const parentAndChild: UiTree = {
    captured_at_ms: clock.now(),
    elements: [
      { resourceId: 'btn_submit', contentDescription: 'Submit', type: 'android.widget.Button', clickable: true, enabled: true, visible: true, bounds: [10, 100, 310, 180] },
      { parentId: 0, contentDescription: 'Submit', text: 'Submit', type: 'android.widget.TextView', clickable: false, enabled: true, visible: true, bounds: [40, 120, 280, 160] }
    ]
  }
  const collapsed = await waitForUI(
    { selector: { accessibility_id: 'Submit' }, condition: 'clickable', resolveTapTarget: true, rejectAmbiguous: true, singleObservation: true, singleAttempt: true, timeout_ms: 200 },
    { clock, observe: async () => parentAndChild, resolve: resolveTarget }
  )
  assert.equal(collapsed?.status, 'success')
  assert.equal(collapsed?.element?.resource_id, 'btn_submit')

  const twoButtons: UiTree = {
    captured_at_ms: clock.now(),
    elements: [
      { resourceId: 'btn_a', contentDescription: 'Submit', type: 'android.widget.Button', clickable: true, enabled: true, visible: true, bounds: [10, 100, 310, 180] },
      { resourceId: 'btn_b', contentDescription: 'Submit', type: 'android.widget.Button', clickable: true, enabled: true, visible: true, bounds: [10, 200, 310, 280] }
    ]
  }
  const ambiguous = await waitForUI(
    { selector: { accessibility_id: 'Submit' }, condition: 'clickable', resolveTapTarget: true, rejectAmbiguous: true, singleObservation: true, singleAttempt: true, timeout_ms: 200 },
    { clock, observe: async () => twoButtons, resolve: resolveTarget }
  )
  assert.equal(ambiguous?.error?.code, 'AMBIGUOUS_TARGET')
}

console.log('PASS element targeting and state resolution regression tests')
