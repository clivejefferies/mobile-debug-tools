import assert from 'node:assert/strict'
import { waitForUI } from '../../../src/interact/waits/ui-wait.js'
import { waitForUIChange } from '../../../src/interact/waits/ui-change-wait.js'
import { resolveUiChangeScope } from '../../../src/interact/targeting/target-scope.js'
import type { UiTree } from '../../../src/interact/observation.js'

async function scenario(returnError: boolean) {
  let now = 10000, reads = 0
  const clock = { now: () => now, sleep: async (ms: number) => { now += ms } }
  const tree = (text: string): UiTree => ({ device: { platform: 'android', id: 'fixture' }, screen: text,
    resolution: { width: 100, height: 100 }, captured_at_ms: now, snapshot_revision: reads,
    elements: [{ text, type: 'TextView', visible: true, bounds: [0, 0, 100, 40] }] })
  const failed = (): UiTree => {
    if (!returnError) throw new Error('hierarchy acquisition failed')
    return { ...tree(''), elements: [], error: 'hierarchy acquisition failed' }
  }
  const result = await waitForUI({ platform: 'android', deviceId: 'fixture', selector: { text: 'Done' },
    condition: 'visible', timeout_ms: 1000, poll_interval_ms: 100 }, {
    clock, observe: async () => ++reads === 2 ? failed() : tree('Done'),
    resolve: () => ({ elementId: 'done', text: 'Done', resource_id: null, accessibility_id: null,
      class: 'TextView', bounds: [0, 0, 100, 40], index: 0, state: null })
  })
  assert.equal(result?.status, 'success')
  assert.equal(reads, 4, 'failed acquisition breaks consecutive predicate observations')
  now = 10000; reads = 0
  const changed = await waitForUIChange({ platform: 'android', deviceId: 'fixture', timeout_ms: 2000,
    stability_window_ms: 600, expected_change: 'text_change' }, {
    clock, observe: async () => { ++reads; return reads === 3 ? failed() : tree(reads === 1 ? 'Before' : 'After') },
    scope: (value, scope, target) => resolveUiChangeScope(value, scope, target, () => null)
  })
  assert.equal(changed.success, true)
  assert.equal(changed.elapsed_ms, 1500, 'full stability window starts after the failed acquisition')
  reads = 0
  const absent = await waitForUI({ platform: 'android', deviceId: 'fixture', selector: { text: 'Done' },
    condition: 'not_exists', timeout_ms: 200, poll_interval_ms: 100 }, {
    clock, observe: async () => { reads++; return failed() }, resolve: () => { throw new Error('unexpected resolution') }
  })
  assert.equal(absent?.status, 'timeout', 'unavailable trees cannot prove absence')
  assert.equal(absent?.observed?.condition_satisfied, false)
}

async function run() {
  await scenario(false)
  await scenario(true)

  // Poll 1 error tree retains resolved device for subsequent polls while excluding Poll 1 from validSamples
  let now = 20000
  const seenDevices: Array<string | undefined> = []
  let pollIdx = 0
  const clock = { now: () => now, sleep: async (ms: number) => { now += ms } }
  const pinnedAfterError = await waitForUI({ platform: 'android', selector: { text: 'Ready' },
    condition: 'visible', timeout_ms: 1000, poll_interval_ms: 100 }, {
    clock,
    observe: async (target) => {
      seenDevices.push(target.deviceId)
      pollIdx++
      if (pollIdx === 1) {
        return { device: { platform: 'android', id: 'pinned-dev' }, screen: '', resolution: { width: 0, height: 0 },
          elements: [], error: 'transient dump failure' }
      }
      return { device: { platform: 'android', id: target.deviceId ?? 'other' }, screen: 'Ready',
        resolution: { width: 100, height: 100 }, captured_at_ms: now, snapshot_revision: pollIdx,
        elements: [{ text: 'Ready', type: 'TextView', visible: true, bounds: [0, 0, 100, 40] }] }
    },
    resolve: () => ({ elementId: 'ready', text: 'Ready', resource_id: null, accessibility_id: null,
      class: 'TextView', bounds: [0, 0, 100, 40], index: 0, state: null })
  })
  assert.equal(pinnedAfterError?.status, 'success')
  assert.deepEqual(seenDevices, [undefined, 'pinned-dev', 'pinned-dev'])

  // Polls/samples completing after deadline do not return late success
  now = 30000
  let lateReads = 0
  const lateUi = await waitForUI({ platform: 'android', deviceId: 'fixture', selector: { text: 'Done' },
    condition: 'visible', timeout_ms: 200, poll_interval_ms: 100 }, {
    clock,
    observe: async () => {
      lateReads++
      if (lateReads === 2) now += 150
      return { device: { platform: 'android', id: 'fixture' }, screen: 'Done',
        resolution: { width: 100, height: 100 }, captured_at_ms: now, snapshot_revision: lateReads,
        elements: [{ text: 'Done', type: 'TextView', visible: true, bounds: [0, 0, 100, 40] }] }
    },
    resolve: () => ({ elementId: 'done', text: 'Done', resource_id: null, accessibility_id: null,
      class: 'TextView', bounds: [0, 0, 100, 40], index: 0, state: null })
  })
  assert.equal(lateUi?.status, 'timeout')
  assert.equal(lateUi?.error?.code, 'TIMEOUT')
  assert.equal(lateUi?.observed?.condition_satisfied, true)

  now = 40000
  let lateChangeReads = 0
  const lateChange = await waitForUIChange({ platform: 'android', deviceId: 'fixture', timeout_ms: 200,
    stability_window_ms: 0, expected_change: 'text_change' }, {
    clock,
    observe: async () => {
      lateChangeReads++
      if (lateChangeReads === 2) now += 50
      return { device: { platform: 'android', id: 'fixture' }, screen: '',
        resolution: { width: 100, height: 100 }, captured_at_ms: now, snapshot_revision: lateChangeReads,
        elements: [{ text: lateChangeReads === 1 ? 'Before' : 'After', type: 'TextView', visible: true, bounds: [0, 0, 100, 40] }] }
    },
    scope: (value, scope, target) => resolveUiChangeScope(value, scope, target, () => null)
  })
  assert.equal(lateChange.success, false)
  assert.equal(lateChange.timeout, true)
  assert.equal(lateChange.reason, 'timeout')

  console.log('PASS wait stability resets after thrown and returned observation errors')
}
run().catch(error => { console.error(error); process.exitCode = 1 })
