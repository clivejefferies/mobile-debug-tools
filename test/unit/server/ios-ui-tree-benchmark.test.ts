import assert from 'node:assert/strict'
import { loadingOnly, readyAfterResponse } from '../../device/automated/latency-ios/fixture-network.js'
import { parseMetric, type TreeMetric } from '../../device/automated/latency/end-to-end-report.js'

assert.equal(loadingOnly({ elements: [{ resourceId: 'loading' }] }), true)
assert.equal(loadingOnly({ elements: [{ resourceId: 'loading' }, { resourceId: 'ready' }] }), false)
const tree = { elements: [{ resourceId: 'ready' }, { resourceId: 'value', text: 'test-value' }] }
const started: TreeMetric = { event: 'ui_tree_metric', type: 'physical_read_started',
  acquisition_id: 'read', host_monotonic_ns: '100', attempt_index: 1 }
const done: TreeMetric = { event: 'ui_tree_metric', type: 'acquisition_completed', acquisition_id: 'read' }
const decoded = parseMetric(JSON.stringify({ ...started, raw_ui: tree }))
assert.ok(decoded)
assert.equal('raw_ui' in decoded, false)
assert.equal(readyAfterResponse(tree, 'test-value', [started, done], 99n), true)
assert.equal(readyAfterResponse(tree, 'another-value', [started, done], 99n), false)
assert.throws(() => readyAfterResponse(tree, 'test-value', [started, done], 100n), /NOT_FRESH/)
assert.throws(() => readyAfterResponse(tree, 'test-value', [started, { ...done, acquisition_id: 'other' }], 99n), /NOT_FRESH/)
