import assert from 'node:assert'
import { validateDiagnosticLogsOptions } from '../../../src/contracts/diagnostic-logs.js'
import { buildDiagnosticLogResult } from '../../../src/observe/logs/diagnostic-filter.js'
import { redactAndBoundMessage } from '../../../src/observe/logs/redact.js'
import { iOSObserve, _resetIOSExecCommandForTests, _setIOSExecCommandForTests } from '../../../src/observe/ios.js'
import { _setDeviceListersForTests, _resetDeviceListersForTests } from '../../../src/utils/resolve-device.js'
import { handleToolCall } from '../../../src/server-core.js'
import type { StructuredLogEntry } from '../../../src/types.js'

function testValidation() {
  const defaults = validateDiagnosticLogsOptions({})
  assert.strictEqual(defaults.diagnosticMode, false)
  assert.strictEqual(defaults.maxDiagnosticEntries, 50)

  assert.throws(() => validateDiagnosticLogsOptions({ diagnosticMode: 'yes' }), /INVALID_ARGUMENT/)
  assert.throws(() => validateDiagnosticLogsOptions({ includeCategories: ['crash'] }), /INVALID_ARGUMENT/)
  assert.throws(() => validateDiagnosticLogsOptions({ maxDiagnosticEntries: 10 }), /INVALID_ARGUMENT/)
  assert.throws(() => validateDiagnosticLogsOptions({ diagnosticMode: true, includeCategories: [] }), /INVALID_ARGUMENT/)
  assert.throws(() => validateDiagnosticLogsOptions({ diagnosticMode: true, includeCategories: ['bogus'] }), /INVALID_ARGUMENT/)
  assert.throws(() => validateDiagnosticLogsOptions({ diagnosticMode: true, maxDiagnosticEntries: 0 }), /INVALID_ARGUMENT/)
  assert.throws(() => validateDiagnosticLogsOptions({ diagnosticMode: true, maxDiagnosticEntries: 201 }), /INVALID_ARGUMENT/)
}

function testRedactionAndBounds() {
  const secret = 'Authorization: Bearer super_secret_token_12345 api_key=abc123456 token=plain_tok_99 password=abc {"password":"xyz","authToken":"tok123"} eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'
  const redacted = redactAndBoundMessage(secret)
  assert.strictEqual(redacted.redacted, true)
  assert.ok(!redacted.text.includes('super_secret_token_12345'))
  assert.ok(!redacted.text.includes('abc123456'))
  assert.ok(!redacted.text.includes('plain_tok_99'))
  assert.ok(!redacted.text.includes('=abc'))
  assert.ok(!redacted.text.includes('"xyz"'))
  assert.ok(!redacted.text.includes('"tok123"'))
  assert.ok(!redacted.text.includes('dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'))
  assert.ok(redacted.text.includes('[REDACTED]'))
  assert.ok(redacted.text.includes('[REDACTED_JWT]'))

  const longMsg = 'E'.repeat(700)
  const bounded = redactAndBoundMessage(longMsg)
  assert.strictEqual(bounded.redacted, false)
  assert.strictEqual(bounded.text.length, 512)
  assert.ok(bounded.text.endsWith('...'))
}

function testAndroidNoisyBaselineAndAdversarial() {
  const base = Date.parse('2026-12-18T20:00:00.000Z')
  const logs: StructuredLogEntry[] = [
    { timestamp: new Date(base).toISOString(), level: 'DEBUG', tag: 'dalvikvm', pid: 999, message: 'GC_CONCURRENT freed 2048K' },
    { timestamp: new Date(base + 1000).toISOString(), level: 'INFO', tag: 'OpenGLRenderer', pid: 1001, message: 'Davey! duration=16ms' },
    { timestamp: new Date(base + 2000).toISOString(), level: 'INFO', tag: 'AppScreen', pid: 1001, message: 'Help text: SIGSEGV and TimeoutException with crash_report_enabled=false' },
    { timestamp: new Date(base + 2500).toISOString(), level: 'ERROR', tag: 'com.example.app', pid: 1001, message: 'Checkout request failed' },
    { timestamp: new Date(base + 2600).toISOString(), level: 'ERROR', tag: 'StartupTracker', pid: 888, message: 'Init warning without app PID' },
    { timestamp: new Date(base + 2700).toISOString(), level: 'ERROR', tag: 'ActivityManager', pid: 500, message: 'Permission denied for com.example.app' },
    { timestamp: new Date(base + 3000).toISOString(), level: 'ERROR', tag: 'ActivityManager', pid: 500, message: 'ANR in com.example.app (com.example.app/.MainActivity)' },
    { timestamp: new Date(base + 4000).toISOString(), level: 'ERROR', tag: 'AndroidRuntime', pid: 1001, message: 'FATAL EXCEPTION: main Bearer top_secret_token_999' },
    { timestamp: new Date(base + 5000).toISOString(), level: 'ERROR', tag: 'WindowManager', pid: 500, message: 'Win death: Window{abc}' }
  ]

  const result = buildDiagnosticLogResult({
    logs,
    platform: 'android',
    deviceId: 'emulator-5554',
    collectionSource: 'broad',
    appId: 'com.example.app',
    pidScope: 1001,
    rawLimitApplied: 50,
    options: validateDiagnosticLogsOptions({ diagnosticMode: true })
  })

  assert.strictEqual(result.counts_by_category.background_noise, 2)
  assert.strictEqual(result.noise_summary.suppressed_count, 2)
  assert.strictEqual(result.counts_by_category.app_error, 1)
  assert.strictEqual(result.counts_by_category.timeout, 1)
  assert.strictEqual(result.counts_by_category.crash, 1)
  assert.strictEqual(result.counts_by_category.system_error, 2)
  assert.strictEqual(result.counts_by_category.unknown, 2)

  const crashSignal = result.signals.find(s => s.category === 'crash')
  assert.ok(crashSignal)
  assert.strictEqual(crashSignal.attribution, 'app')
  assert.strictEqual(crashSignal.redacted, true)
  assert.ok(!crashSignal.entry.message.includes('top_secret_token_999'))

  const adversarialSignal = result.signals.find(s => s.entry.message.includes('SIGSEGV'))
  assert.ok(adversarialSignal)
  assert.strictEqual(adversarialSignal.category, 'unknown')

  const startupSignal = result.signals.find(s => s.entry.tag === 'StartupTracker')
  assert.ok(startupSignal)
  assert.strictEqual(startupSignal.attribution, 'unknown')
  assert.strictEqual(startupSignal.category, 'unknown')

  const appErrorOnly = buildDiagnosticLogResult({
    logs,
    platform: 'android',
    deviceId: 'emulator-5554',
    collectionSource: 'broad',
    appId: 'com.example.app',
    pidScope: 1001,
    rawLimitApplied: 50,
    options: validateDiagnosticLogsOptions({ diagnosticMode: true, includeCategories: ['app_error'] })
  })
  assert.strictEqual(appErrorOnly.signals.length, 1)
  assert.strictEqual(appErrorOnly.signals[0].entry.tag, 'com.example.app')
}

function testIncompleteMetadataAndTruncation() {
  const logs: StructuredLogEntry[] = [
    { timestamp: null, level: 'ERROR', tag: '', pid: null, message: 'Unhandled failure 1' },
    { timestamp: null, level: 'ERROR', tag: '', pid: null, message: 'Unhandled failure 2' },
    { timestamp: null, level: 'ERROR', tag: '', pid: null, message: 'Unhandled failure 3' }
  ]

  const result = buildDiagnosticLogResult({
    logs,
    platform: 'ios',
    deviceId: 'sim-1',
    collectionSource: 'broad',
    rawLimitApplied: 50,
    options: validateDiagnosticLogsOptions({ diagnosticMode: true, maxDiagnosticEntries: 2 })
  })

  assert.strictEqual(result.truncation.inspected_count, 3)
  assert.strictEqual(result.truncation.returned_signal_count, 2)
  assert.strictEqual(result.truncation.truncated, true)
  assert.strictEqual(result.time_bounds.entry_count_without_timestamp, 3)
  assert.ok(result.provenance.unsupported_signals.includes('missing_pid_attribution'))
  assert.ok(result.provenance.unsupported_signals.includes('missing_tag_attribution'))
  assert.ok(result.provenance.unsupported_signals.includes('missing_timestamps'))
  assert.strictEqual(result.signals[0].attribution, 'unknown')
  assert.strictEqual(result.evidence_correlation.event_time_comparable, false)
  assert.ok(result.evidence_correlation.causality_note.includes('do not prove causal ownership'))
}

async function testIOSGetLogsToolIntegration() {
  const iosLogs = [
    '2026-12-18 20:00:00.000 MyApp[222:1] <Debug> com.apple.CoreAnalytics: routine analytics event',
    '2026-12-18 20:00:01.000 MyApp[222:1] <Error> com.example.myapp: Terminating app due to uncaught exception'
  ].join('\n')

  try {
    _setDeviceListersForTests({
      listAndroidDevices: async () => [],
      listIOSDevices: async () => [
        { platform: 'ios', id: 'sim-booted', osVersion: '18.0', model: 'iPhone 16', simulator: true },
        { platform: 'ios', id: 'sim-other', osVersion: '18.0', model: 'iPhone 16', simulator: true }
      ]
    })
    _setIOSExecCommandForTests(async (args: string[]) => {
      if (args.includes('pgrep')) return { output: '222\n', device: { platform: 'ios', id: 'sim-booted' } }
      if (args.includes('log') && args.includes('show')) return { output: iosLogs, device: { platform: 'ios', id: 'sim-booted' } }
      throw new Error(`Unexpected args: ${JSON.stringify(args)}`)
    })

    // Ensure raw get_logs preserves 2-block output
    const rawRes = await handleToolCall('get_logs', { platform: 'ios', deviceId: 'sim-booted' })
    assert.strictEqual(rawRes.content.length, 2)
    const rawLogsBlock = JSON.parse(rawRes.content[1].text || '{}')
    assert.strictEqual(rawLogsBlock.logs.length, 2)

    // Ensure diagnosticMode returns 1-block structured diagnostic output without raw crashLines
    const [diagRes, otherRes] = await Promise.all([
      handleToolCall('get_logs', {
        platform: 'ios',
        deviceId: 'sim-booted',
        diagnosticMode: true,
        actionRef: { sessionId: 'foreign-session', actionId: 'act-1' }
      }),
      handleToolCall('get_logs', {
        platform: 'ios',
        deviceId: 'sim-other',
        diagnosticMode: true,
        includeCategories: ['background_noise']
      })
    ])
    assert.strictEqual(diagRes.content.length, 1)
    const payload = JSON.parse(diagRes.content[0].text || '{}')
    assert.strictEqual(payload.result.diagnosticMode, true)
    assert.strictEqual(payload.result.crashLines, undefined)
    assert.strictEqual(payload.result.diagnostic.counts_by_category.crash, 1)
    assert.strictEqual(payload.result.diagnostic.noise_summary.suppressed_count, 1)
    assert.strictEqual(payload.result.diagnostic.evidence_correlation.session_id, payload.evidence.session_id)
    assert.strictEqual(payload.result.diagnostic.evidence_correlation.association, 'unavailable')
    assert.strictEqual(payload.result.diagnostic.evidence_correlation.event_time_comparable, false)

    const otherPayload = JSON.parse(otherRes.content[0].text || '{}')
    assert.strictEqual(otherPayload.result.diagnostic.provenance.device_id, 'sim-other')
    assert.strictEqual(otherPayload.result.diagnostic.signals.length, 1)
    assert.strictEqual(otherPayload.result.diagnostic.signals[0].category, 'background_noise')
    assert.strictEqual(otherPayload.result.diagnostic.evidence_correlation.association, 'none')
  } finally {
    _resetIOSExecCommandForTests()
    _resetDeviceListersForTests()
  }
  // Keep iOSObserve referenced for test isolation sanity
  assert.ok(iOSObserve)
}

async function run() {
  testValidation()
  testRedactionAndBounds()
  testAndroidNoisyBaselineAndAdversarial()
  testIncompleteMetadataAndTruncation()
  await testIOSGetLogsToolIntegration()
  console.log('diagnostic-logs unit tests passed')
}

run().catch(err => {
  console.error(err)
  process.exit(1)
})
