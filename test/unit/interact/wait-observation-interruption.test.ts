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
  console.log('PASS wait stability resets after thrown and returned observation errors')
}
run().catch(error => { console.error(error); process.exitCode = 1 })
