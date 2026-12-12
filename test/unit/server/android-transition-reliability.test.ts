import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { handleToolCall, toolDefinitions } from '../../../src/server-core.js'
import { handleExpectElementVisible, handleWaitForUI, handleWaitForUIChange } from '../../../src/server/handlers/interact.js'
import { expectElementAbsent } from '../../../src/server/handlers/journey-assertions.js'
import { ToolsInteract } from '../../../src/interact/index.js'
import { ToolsObserve, AndroidObserve } from '../../../src/observe/index.js'
import { withDeviceReadinessProbe } from '../../../src/observe/device-readiness.js'
import { deriveSnapshotMetadata, hasSnapshotBaseline, resetSnapshotMetadataForTests } from '../../../src/observe/snapshot-metadata.js'
import { _setDeviceListersForTests, _resetDeviceListersForTests } from '../../../src/utils/resolve-device.js'
import { markDispatchStarted, remainingBudget, runWithBudget } from '../../../src/utils/operation-budget.js'

const device = { platform: 'android' as const, id: 'emulator-5554', osVersion: '16', model: 'sdk_gphone64_arm64', simulator: true }
const decode = (r: Awaited<ReturnType<typeof handleToolCall>>) => JSON.parse(r.content[0].text!)

async function run() {
  const originalTree = ToolsObserve.getUITreeHandler
  const originalFingerprint = ToolsObserve.getScreenFingerprintHandler
  const originalTap = ToolsInteract.tapHandler
  const originalNativeTree = AndroidObserve.prototype.getUITree

  try {
    // 1. Tool-definition guidance never instructs unconditional retry after dispatch
    for (const name of ['tap', 'tap_element', 'swipe', 'type_text', 'press_back', 'expect_element_visible', 'expect_screen']) {
      const def = toolDefinitions.find(t => t.name === name)
      assert.ok(def?.description, `missing definition for ${name}`)
      assert.ok(!/TIMEOUT → retry once\b/.test(def.description!), `${name} must not advise unconditional retry on timeout`)
      assert.ok(!/retry the action after re-resolving/.test(def.description!), `${name} must not advise re-dispatching on verification timeout`)
    }

    // 2. Pre-dispatch ACTION_TIMEOUT in verificationMode: "full" reports ACTION_TIMEOUT (never Device not found / UNKNOWN)
    _setDeviceListersForTests({
      listAndroidDevices: async () => {
        await new Promise(resolve => setTimeout(resolve, 120))
        remainingBudget()
        return [device]
      }
    })
    ToolsObserve.getScreenFingerprintHandler = async () => {
      await new Promise(resolve => setTimeout(resolve, 120))
      remainingBudget()
      return { fingerprint: 'fp_before' } as any
    }
    let tapCalls = 0
    ToolsInteract.tapHandler = async () => { tapCalls++; markDispatchStarted(); return { device, success: true, x: 10, y: 20 } }

    const preTimeout = decode(await withDeviceReadinessProbe(
      async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      () => handleToolCall('tap', { platform: 'android', deviceId: device.id, x: 10, y: 20, verificationMode: 'full', actionTimeoutMs: 100, responseMode: 'compact' })
    ))
    assert.equal(tapCalls, 0, 'pre-dispatch timeout must not invoke tapHandler')
    assert.equal(preTimeout.success, false)
    assert.equal(preTimeout.failure_code, 'ACTION_TIMEOUT', JSON.stringify(preTimeout))
    assert.equal(preTimeout.dispatch_started, false)
    assert.equal(preTimeout.delivery_status, 'not_delivered')
    assert.equal(preTimeout.retryable, true)

    // 3. Post-dispatch ACTION_TIMEOUT in verificationMode: "full" preserves delivery + verification.status: "unavailable"
    _setDeviceListersForTests({ listAndroidDevices: async () => [device] })
    let fpCalls = 0
    ToolsObserve.getScreenFingerprintHandler = async () => {
      fpCalls++
      if (fpCalls === 1) return { fingerprint: 'fp_before', captured_at_ms: Date.now() } as any
      await new Promise(resolve => setTimeout(resolve, 140))
      remainingBudget()
      return { fingerprint: 'fp_after' } as any
    }
    const postTimeoutRaw = await withDeviceReadinessProbe(
      async () => ({ exitCode: 0, stdout: 'Power Manager State:\n  mWakefulness=Awake\n  mWakefulnessChanging=false\nKeyguardServiceDelegate\n  showing=false\n  mIsShowing=false', stderr: '' }),
      () => handleToolCall('tap', { platform: 'android', deviceId: device.id, x: 10, y: 20, verificationMode: 'full', actionTimeoutMs: 100, responseMode: 'compact' })
    )
    const postTimeout = decode(postTimeoutRaw)
    assert.equal(tapCalls, 1)
    assert.equal(postTimeout.success, true, JSON.stringify(postTimeout))
    assert.equal(postTimeout.delivery_status, 'delivered')
    assert.equal(postTimeout.dispatch_started, true)
    assert.deepEqual(postTimeout.verification, { mode: 'full', status: 'unavailable' })
    assert.deepEqual(postTimeout.verification_diagnostic, { code: 'VERIFICATION_UNAVAILABLE', retryable: true })
    assert.equal(postTimeout.observed_state.status, 'unknown')
    assert.ok(Buffer.byteLength(postTimeoutRaw.content[0].text!) <= 1280 + Buffer.byteLength(device.id))

    const diag = decode(await handleToolCall('get_interaction_diagnostics', {
      sessionId: postTimeout.diagnostics.session_id,
      resultId: postTimeout.diagnostics.result_id
    }))
    assert.equal(diag.success, true)
    assert.equal(diag.result.ui_fingerprint_before, 'fp_before')
    assert.equal(diag.result.ui_fingerprint_after, null)
    assert.equal(tapCalls, 1, 'diagnostics lookup must not replay tap')

    // 4. Standalone wait_for_ui bounds slow observations, retains device, and classifies 0-sample vs 1-sample vs mismatch
    ToolsObserve.getUITreeHandler = originalTree
    let nativeMode: 'hang' | 'singleLateMatch' | 'settledEmpty' | 'attempt2Match' | 'mismatchThenHang' | 'absent25ms' = 'hang'
    let nativeCalls = 0
    AndroidObserve.prototype.getUITree = async () => {
      nativeCalls++
      if (nativeMode === 'hang' || (nativeMode === 'attempt2Match' && nativeCalls === 1) || (nativeMode === 'mismatchThenHang' && nativeCalls >= 2)) {
        const waitMs = remainingBudget(250)
        await new Promise(resolve => setTimeout(resolve, waitMs))
        if (waitMs < 250) {
          // Node timers can wake before the remaining budget has elapsed.
          // Model a native timeout only once the enclosing budget expires.
          for (;;) {
            const remaining = remainingBudget()
            await new Promise(resolve => setTimeout(resolve, Math.max(1, remaining)))
          }
        }
        remainingBudget()
      }
      if (nativeMode === 'absent25ms') await new Promise(resolve => setTimeout(resolve, 25))
      if (nativeMode === 'attempt2Match' && nativeCalls === 2) await new Promise(resolve => setTimeout(resolve, 45))
      const elements = nativeMode === 'settledEmpty' || nativeMode === 'mismatchThenHang' || nativeMode === 'absent25ms'
        ? [{ type: 'TextView', text: 'Session no longer active', visible: true, enabled: true, clickable: false, bounds: [0, 0, 100, 40] }]
        : [{ type: 'TextView', text: 'Onboarding Complete', visible: true, enabled: true, clickable: false, bounds: [0, 0, 100, 40] }]
      if (nativeMode === 'singleLateMatch') await new Promise(resolve => setTimeout(resolve, 90))
      const body = { device, screen: '', resolution: { width: 720, height: 1600 }, elements }
      return { ...body, ...deriveSnapshotMetadata('android:emulator-5554', body, 'ui_tree') } as any
    }

    // 4a. Zero completed observations -> bounded TIMEOUT + device retained
    const startedHang = performance.now()
    const zeroObs = decode(await handleToolCall('wait_for_ui', {
      platform: 'android', deviceId: device.id, selector: { text: 'Onboarding Complete' }, condition: 'visible', timeout_ms: 80
    }))
    assert.ok(performance.now() - startedHang < 220, 'standalone wait_for_ui must bound slow acquisition')
    assert.equal(zeroObs.status, 'timeout')
    assert.equal(zeroObs.error.code, 'TIMEOUT')
    assert.equal(zeroObs.observed.condition_satisfied, false)
    assert.equal(zeroObs.device?.id, device.id)

    // 4b. Pre-resolution validation failure omits device
    const invalidSel = decode(await handleToolCall('wait_for_ui', { platform: 'android', deviceId: device.id, selector: {} }))
    assert.equal(invalidSel.error.code, 'INVALID_SELECTOR')
    assert.equal(invalidSel.device, undefined)

    // 4c. Multi-attempt retry (including fractional max_attempts: 1.5 -> 2 attempts) survives Attempt 1 budget expiry and preserves Attempt 2 window
    nativeMode = 'attempt2Match'; nativeCalls = 0
    const retried = decode(await handleToolCall('wait_for_ui', {
      platform: 'android', deviceId: device.id, selector: { text: 'Onboarding Complete' }, condition: 'visible',
      timeout_ms: 120, poll_interval_ms: 50, retry: { max_attempts: 1.5, backoff_ms: 10 }
    }))
    assert.equal(retried.status, 'success', JSON.stringify(retried))
    assert.equal(retried.device?.id, device.id)
    assert.equal(retried.metrics.attempts, 2)

    // 4d. Enclosing operation budget expiry rethrows ACTION_TIMEOUT even when local timeout_ms equals enclosing budget
    nativeMode = 'hang'; nativeCalls = 0
    await assert.rejects(
      () => runWithBudget(50, () => handleWaitForUI({
        platform: 'android', deviceId: device.id, selector: { text: 'Onboarding Complete' }, timeout_ms: 50
      })),
      /ACTION_TIMEOUT/
    )
    await assert.rejects(
      () => runWithBudget(50, () => handleWaitForUIChange({
        platform: 'android', deviceId: device.id, expected_change: 'text_change', timeout_ms: 50
      })),
      /ACTION_TIMEOUT/
    )
    await assert.rejects(
      () => runWithBudget(50, () => handleExpectElementVisible({
        platform: 'android', deviceId: device.id, selector: { text: 'Onboarding Complete' }, timeout_ms: 50
      })),
      /ACTION_TIMEOUT/
    )

    // 4d-2. Standalone mismatch on Poll 1 followed by hanging Poll 2 preserves ELEMENT_NOT_FOUND
    nativeMode = 'mismatchThenHang'; nativeCalls = 0
    const preservedMismatch = decode(await handleToolCall('wait_for_ui', {
      platform: 'android', deviceId: device.id, selector: { text: 'Onboarding Complete' }, condition: 'visible',
      timeout_ms: 110, poll_interval_ms: 50
    }))
    assert.equal(preservedMismatch.status, 'timeout')
    assert.equal(preservedMismatch.error.code, 'ELEMENT_NOT_FOUND', JSON.stringify(preservedMismatch))
    assert.equal(preservedMismatch.device?.id, device.id)

    // 4d-3. tap_element with live actionTimeoutMs and expired waitFor.timeoutMs reports ACTION_TIMEOUT (not ELEMENT_NOT_FOUND)
    nativeMode = 'mismatchThenHang'; nativeCalls = 0
    const tapWaitExpired = decode(await withDeviceReadinessProbe(
      async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      () => handleToolCall('tap_element', {
        platform: 'android', deviceId: device.id, selector: { text: 'Onboarding Complete' },
        actionTimeoutMs: 5000, waitFor: { condition: 'visible', timeoutMs: 110, pollIntervalMs: 50 },
        verificationMode: 'none', responseMode: 'compact'
      })
    ))
    assert.equal(tapWaitExpired.success, false)
    assert.equal(tapWaitExpired.failure_code, 'ACTION_TIMEOUT', JSON.stringify(tapWaitExpired))

    // 4d-4. expectElementAbsent (timeout_ms: 0, singleObservation: true, singleAttempt: true) retains enclosing assertion budget
    nativeMode = 'absent25ms'; nativeCalls = 0
    const absentResult = await runWithBudget(600, () => expectElementAbsent({
      selector: { text: 'Onboarding Complete' }, timeoutMs: 500, pollIntervalMs: 100, platform: 'android', deviceId: device.id
    }))
    assert.equal(absentResult.success, true, JSON.stringify(absentResult))

    // 4e. Single late unstabilized match -> TIMEOUT with condition_satisfied: true (never ELEMENT_NOT_FOUND)
    nativeMode = 'singleLateMatch'; nativeCalls = 0
    const singleLate = decode(await handleToolCall('wait_for_ui', {
      platform: 'android', deviceId: device.id, selector: { text: 'Onboarding Complete' }, condition: 'visible',
      timeout_ms: 110, poll_interval_ms: 50
    }))
    assert.equal(singleLate.status, 'timeout')
    assert.equal(singleLate.error.code, 'TIMEOUT', JSON.stringify(singleLate))
    assert.equal(singleLate.observed.condition_satisfied, true)
    assert.equal(singleLate.device?.id, device.id)

    // 4f. Settled requireReady: true screen with 0 matches -> ELEMENT_NOT_FOUND + settled readiness + device retained
    nativeMode = 'settledEmpty'; nativeCalls = 0
    const settledMismatch = decode(await withDeviceReadinessProbe(
      async () => ({ exitCode: 0, stdout: 'Power Manager State:\n  mWakefulness=Awake\n  mWakefulnessChanging=false\nKeyguardServiceDelegate\n  showing=false\n  mIsShowing=false', stderr: '' }),
      () => handleToolCall('wait_for_ui', {
        platform: 'android', deviceId: device.id, selector: { text: 'Home Dashboard' }, condition: 'visible',
        timeout_ms: 900, poll_interval_ms: 260, requireReady: true
      })
    ))
    assert.equal(settledMismatch.status, 'timeout')
    assert.equal(settledMismatch.error.code, 'ELEMENT_NOT_FOUND', JSON.stringify(settledMismatch))
    assert.equal(settledMismatch.readiness.state, 'settled')
    assert.equal(settledMismatch.device?.id, device.id)

    // 4g. wait_for_ui_change requireReady: true timeout on hanging first read keeps sample_count: 0 + device
    nativeMode = 'hang'; nativeCalls = 0
    const changeTimeout = decode(await withDeviceReadinessProbe(
      async () => ({ exitCode: 0, stdout: 'Power Manager State:\n  mWakefulness=Awake\n  mWakefulnessChanging=false\nKeyguardServiceDelegate\n  showing=false\n  mIsShowing=false', stderr: '' }),
      () => handleToolCall('wait_for_ui_change', {
        platform: 'android', deviceId: device.id, expected_change: 'text_change', timeout_ms: 100, requireReady: true
      })
    ))
    assert.equal(changeTimeout.success, false)
    assert.equal(changeTimeout.timeout, true)
    assert.equal(changeTimeout.readiness.sample_count, 0, JSON.stringify(changeTimeout))
    assert.ok(changeTimeout.readiness.limitations.includes('DEADLINE_EXCEEDED'))
    assert.equal(changeTimeout.device?.id, device.id)

    // 4h. expect_element_visible bounds slow observation and retains device
    nativeMode = 'hang'; nativeCalls = 0
    const expectTimedOut = decode(await handleToolCall('expect_element_visible', {
      platform: 'android', deviceId: device.id, selector: { text: 'Onboarding Complete' }, timeout_ms: 100
    }))
    assert.equal(expectTimedOut.success, false)
    assert.equal(expectTimedOut.failure_code, 'TIMEOUT')
    assert.equal(expectTimedOut.device?.id, device.id)

    // 5. Multi-poll wait pins resolved device after Poll 1, and omitted-platform ambiguity does not fall through to iOS
    nativeMode = 'settledEmpty'; nativeCalls = 0
    let listCalls = 0
    const pixel = { platform: 'android' as const, id: 'pixel-wireless', osVersion: '17', model: 'Pixel 9 Pro', simulator: false }
    _setDeviceListersForTests({
      listAndroidDevices: async () => { listCalls++; return [device, pixel] },
      listIOSDevices: async () => { throw new Error('must not fall through to iOS on ambiguous Android targets') }
    })
    const pinnedSuccess = decode(await handleToolCall('wait_for_ui', {
      platform: 'android', deviceId: device.id, selector: { text: 'Session no longer active' }, condition: 'visible',
      timeout_ms: 1000, poll_interval_ms: 50
    }))
    assert.equal(pinnedSuccess.status, 'success')
    assert.equal(nativeCalls, 2)
    assert.equal(listCalls, 1, 'wait_for_ui must pin resolved device after Poll 1')

    const ambigAndroid = decode(await handleToolCall('get_ui_tree', { platform: 'android' }))
    assert.match(ambigAndroid.error?.message ?? '', /Multiple matching devices found/)
    const omittedPlatformAmbig = decode(await handleToolCall('capture_debug_snapshot', {}))
    assert.match(omittedPlatformAmbig.error?.message ?? '', /Multiple matching devices found/)
    for (const [tool, toolArgs] of [
      ['wait_for_ui', { platform: 'android', selector: { text: 'Fast' }, timeout_ms: 2000 }],
      ['wait_for_ui', { platform: 'android', selector: { text: 'Fast' }, timeout_ms: 2000, requireReady: true }],
      ['wait_for_ui_change', { platform: 'android', expected_change: 'text_change', timeout_ms: 2000 }],
      ['wait_for_ui_change', { platform: 'android', expected_change: 'text_change', timeout_ms: 2000, requireReady: true }],
      ['expect_element_visible', { platform: 'android', selector: { text: 'Fast' }, timeout_ms: 2000 }],
      ['get_app_readiness', { platform: 'android', timeoutMs: 2000 }]
    ] as const) {
      const ambigStarted = performance.now()
      const ambigRes = decode(await handleToolCall(tool, toolArgs))
      assert.ok(performance.now() - ambigStarted < 300, `${tool} must fail fast on initial device ambiguity`)
      assert.match(ambigRes.error?.message ?? '', /Multiple matching devices found/, `${tool}: ${JSON.stringify(ambigRes)}`)
    }

    // Standalone adjust_control preserves converged success when final optional fingerprint read times out
    _setDeviceListersForTests({ listAndroidDevices: async () => [device] })
    ToolsObserve.getUITreeHandler = async () => ({
      device, screen: '', resolution: { width: 720, height: 1600 },
      elements: [{ text: 'Volume', type: 'android.widget.SeekBar', clickable: true, enabled: true, visible: true,
        bounds: [0, 0, 200, 40], resourceId: 'seek_vol', state: { value: 50, raw_value: 50, value_range: { min: 0, max: 100 } } }]
    }) as any
    let adjustFpCalls = 0
    ToolsObserve.getScreenFingerprintHandler = async () => {
      adjustFpCalls++
      if (adjustFpCalls === 1) return { fingerprint: 'fp_adj_before' } as any
      throw new Error('ACTION_TIMEOUT')
    }
    const adjusted = decode(await withDeviceReadinessProbe(
      async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      () => handleToolCall('adjust_control', { platform: 'android', deviceId: device.id, selector: { text: 'Volume' }, targetValue: 50 })
    ))
    assert.equal(adjusted.success, true, JSON.stringify(adjusted))
    assert.equal(adjusted.converged, true)
    assert.equal(adjusted.ui_fingerprint_after, null)
    ToolsObserve.getUITreeHandler = originalTree
    ToolsObserve.getScreenFingerprintHandler = originalFingerprint

    // 6. Fake-ADB verification: explicit deviceId skips non-target getprop, reuses metadata, and preserves other device snapshots
    _resetDeviceListersForTests()
    AndroidObserve.prototype.getUITree = originalNativeTree
    const fakeDir = mkdtempSync(path.join(tmpdir(), 'mcp-adb-opt-'))
    const fakeAdb = path.join(fakeDir, 'adb')
    const adbLog = path.join(fakeDir, 'adb.log')
    const prevAdb = process.env.ADB_PATH
    writeFileSync(adbLog, '')
    writeFileSync(fakeAdb, `#!/usr/bin/env node
const fs = require('fs')
const args = process.argv.slice(2).join(' ')
fs.appendFileSync(${JSON.stringify(adbLog)}, args + '\\n')
if (args === 'devices -l') {
  console.log('List of devices attached\\nemulator-5554          device product:sdk model:sdk\\npixel-wireless         device product:caiman model:Pixel_9_Pro')
} else if (args.startsWith('-s pixel-wireless')) {
  console.error('UNEXPECTED_PIXEL_PROBE')
  process.exit(1)
} else if (args.includes('ro.build.version.release')) console.log('16')
else if (args.includes('ro.product.model')) console.log('sdk_gphone64_arm64')
else if (args.includes('ro.kernel.qemu')) console.log('1')
else if (args.includes('wm size')) console.log('Physical size: 720x1600')
else if (args.includes('uiautomator dump /proc/self/fd/1 | cat')) {
  console.log('<hierarchy><node class="android.widget.TextView" text="Fast" bounds="[0,0][50,50]" /></hierarchy>UI hierchary dumped to: /proc/self/fd/1')
} else process.exit(1)
`)
    chmodSync(fakeAdb, 0o755)
    process.env.ADB_PATH = fakeAdb
    try {
      const pixelSnap = deriveSnapshotMetadata('android:pixel-wireless', {
        screen: '', resolution: { width: 100, height: 100 },
        elements: [{ text: 'KeepMe', type: 'TextView', bounds: [0, 0, 10, 10], visible: true }] as any
      }, 'ui_tree')
      assert.equal(hasSnapshotBaseline('android:pixel-wireless', pixelSnap.snapshot_revision), true)

      const fastTree = await ToolsObserve.getUITreeHandler({ platform: 'android', deviceId: 'emulator-5554' })
      assert.equal((fastTree as any).error, undefined)
      assert.equal((fastTree as any).device?.model, 'sdk_gphone64_arm64')
      assert.equal(hasSnapshotBaseline('android:pixel-wireless', pixelSnap.snapshot_revision), true, 'other connected Android snapshot history must remain intact')

      const logged = readFileSync(adbLog, 'utf8').trim().split('\n')
      assert.equal(logged.some(l => l.includes('pixel-wireless')), false, `must not probe non-target device: ${logged.join('; ')}`)
      assert.equal(logged.filter(l => l.includes('ro.product.model')).length, 1, `metadata getprop must run once, not twice: ${logged.join('; ')}`)

      // Parallel wm size timeout during failing uiautomator dump must not emit unhandledRejection
      writeFileSync(fakeAdb, `#!/usr/bin/env node
const args = process.argv.slice(2).join(' ')
if (args === 'devices -l') console.log('List of devices attached\\nemulator-5554          device product:sdk model:sdk')
else if (args.includes('ro.build.version.release')) console.log('16')
else if (args.includes('ro.product.model')) console.log('sdk_gphone64_arm64')
else if (args.includes('ro.kernel.qemu')) console.log('1')
else if (args.includes('wm size') || args.includes('uiautomator dump')) setTimeout(() => process.exit(1), 400)
else process.exit(1)
`)
      chmodSync(fakeAdb, 0o755)
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown) => unhandled.push(reason)
      process.on('unhandledRejection', onUnhandled)
      try {
        await assert.rejects(() => runWithBudget(60, () => ToolsObserve.getUITreeHandler({ platform: 'android', deviceId: 'emulator-5554' })), /ACTION_TIMEOUT/)
        await new Promise(resolve => setTimeout(resolve, 30))
        assert.equal(unhandled.length, 0, `expected zero unhandled rejections, got: ${unhandled.map(String).join('; ')}`)
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    } finally {
      if (prevAdb === undefined) delete process.env.ADB_PATH
      else process.env.ADB_PATH = prevAdb
      rmSync(fakeDir, { recursive: true, force: true })
    }

    console.log('PASS Spec 037 Android transition reliability, bounded waits, device retention, and action timeout contracts')
  } finally {
    ToolsObserve.getUITreeHandler = originalTree
    ToolsObserve.getScreenFingerprintHandler = originalFingerprint
    ToolsInteract.tapHandler = originalTap
    AndroidObserve.prototype.getUITree = originalNativeTree
    _resetDeviceListersForTests()
    resetSnapshotMetadataForTests()
  }
}

run().catch(error => {
  console.error(error)
  process.exitCode = 1
})
