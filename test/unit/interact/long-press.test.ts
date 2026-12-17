import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { executeLongPressAction, type LongPressDeps } from '../../../src/interact/long-press.js'
import { AndroidInteract } from '../../../src/interact/android.js'
import { iOSInteract } from '../../../src/interact/ios.js'
import type { ResolvedUiElementContext, UiElement } from '../../../src/interact/model.js'
import type { UiTree } from '../../../src/interact/observation.js'
import { runWithBudget } from '../../../src/utils/operation-budget.js'
import { traverseNode } from '../../../src/utils/android/ui-tree.js'
import { evaluateCondition } from '../../../src/interact/waits/ui-wait-condition.js'
import type { UIElement } from '../../../src/types.js'

function baseDeps(overrides: Partial<LongPressDeps> = {}): LongPressDeps {
  return {
    getResolvedElement: () => null,
    captureFingerprint: async () => 'fp_1',
    getUITree: async (platform, deviceId) => ({
      device: { platform, id: deviceId ?? 'dev-1', osVersion: '14', model: 'Test', simulator: true },
      elements: []
    }),
    currentResolved: () => null,
    targetFromElement: (elementId, el, index) => ({
      elementId,
      text: el.text ?? null,
      resource_id: el.resourceId ?? null,
      accessibility_id: el.contentDescription ?? null,
      class: el.class ?? null,
      bounds: (el.bounds as [number, number, number, number]) ?? null,
      index
    }),
    dispatch: async (platform, x, y, durationMs, deviceId) => ({
      device: { platform, id: deviceId ?? 'dev-1', osVersion: '14', model: 'Test', simulator: true },
      success: true,
      x,
      y,
      duration_ms: durationMs,
      capabilities: { supported: true, platform, target_kind: platform === 'ios' ? 'simulator' : 'emulator' }
    }),
    ...overrides
  }
}

async function testExecuteLongPressAction() {
  let dispatched: unknown = null
  const coordRes = await executeLongPressAction({ x: 120, y: 240, durationMs: 800, platform: 'android', deviceId: 'emu-5554' }, baseDeps({
    dispatch: async (platform, x, y, durationMs, deviceId) => {
      dispatched = { platform, x, y, durationMs, deviceId }
      return {
        device: { platform, id: deviceId ?? 'emu-5554', osVersion: '14', model: 'Pixel', simulator: true },
        success: true, x, y, duration_ms: durationMs,
        capabilities: { supported: true, platform, target_kind: 'emulator' }
      }
    }
  }))
  assert.equal(coordRes.success, true)
  assert.equal(coordRes.action_type, 'long_press')
  assert.equal(coordRes.lifecycle_state, 'pending_verification')
  assert.equal(coordRes.duration_ms, 800)
  assert.equal(coordRes.capabilities?.supported, true)
  assert.equal(coordRes.ui_fingerprint_before, 'fp_1')
  assert.equal(coordRes.ui_fingerprint_after, 'fp_1')
  assert.deepEqual(dispatched, { platform: 'android', x: 120, y: 240, durationMs: 800, deviceId: 'emu-5554' })

  const stored: ResolvedUiElementContext = {
    elementId: 'el-1', platform: 'android', deviceId: 'emu-5554', bounds: [10, 20, 110, 120], index: 0, stable_id: 'stable-1'
  }
  const longClickableEl: UiElement = {
    text: 'Hold me', resourceId: 'hold_btn', bounds: [10, 20, 110, 120],
    visible: true, enabled: true, clickable: false, longClickable: true, stable_id: 'stable-1'
  }
  let elDispatched: unknown = null
  const elRes = await executeLongPressAction({ elementId: 'el-1', durationMs: 950 }, baseDeps({
    getResolvedElement: (id) => (id === 'el-1' ? stored : null),
    getUITree: async () => ({ device: { platform: 'android', id: 'emu-5554', osVersion: '14', model: 'Pixel', simulator: true }, elements: [longClickableEl] } as UiTree),
    currentResolved: (elements) => ({ el: elements[0], index: 0 }),
    dispatch: async (platform, x, y, durationMs, deviceId) => {
      elDispatched = { platform, x, y, durationMs, deviceId }
      return {
        device: { platform, id: deviceId ?? 'emu-5554', osVersion: '14', model: 'Pixel', simulator: true },
        success: true, x, y, duration_ms: durationMs,
        capabilities: { supported: true, platform, target_kind: 'emulator' }
      }
    }
  }))
  assert.equal(elRes.success, true)
  assert.deepEqual(elDispatched, { platform: 'android', x: 60, y: 70, durationMs: 950, deviceId: 'emu-5554' })

  const staleRes = await executeLongPressAction({ elementId: 'missing', durationMs: 800 }, baseDeps())
  assert.equal(staleRes.success, false)
  assert.equal(staleRes.failure_code, 'STALE_REFERENCE')
  assert.equal(staleRes.retryable, true)

  const changedStableRes = await executeLongPressAction({ elementId: 'el-1', durationMs: 800 }, baseDeps({
    getResolvedElement: () => stored,
    getUITree: async () => ({ device: { platform: 'android', id: 'emu-5554', osVersion: '14', model: 'Pixel', simulator: true }, elements: [{ ...longClickableEl, stable_id: 'stable-2' }] } as UiTree),
    currentResolved: (elements) => ({ el: elements[0], index: 0 })
  }))
  assert.equal(changedStableRes.success, false)
  assert.equal(changedStableRes.failure_code, 'STALE_REFERENCE')

  const disabledRes = await executeLongPressAction({ elementId: 'el-1', durationMs: 800 }, baseDeps({
    getResolvedElement: () => stored,
    getUITree: async () => ({ device: { platform: 'android', id: 'emu-5554', osVersion: '14', model: 'Pixel', simulator: true }, elements: [{ ...longClickableEl, enabled: false }] } as UiTree),
    currentResolved: (elements) => ({ el: elements[0], index: 0 })
  }))
  assert.equal(disabledRes.success, false)
  assert.equal(disabledRes.failure_code, 'ELEMENT_NOT_INTERACTABLE')

  const iosSemanticStored: ResolvedUiElementContext = { elementId: 'ios-1', platform: 'ios', deviceId: 'sim-1', bounds: [0, 0, 100, 40], index: 0 }
  const iosSemanticEl: UiElement = {
    label: 'Context Item', bounds: [0, 0, 100, 40], visible: true, enabled: true, clickable: false,
    semantic: { role: 'button', role_source: 'native', is_clickable: false, is_adjustable: false, is_text_input: false, is_scrollable: false, supported_actions: ['long_press'], state: {} }
  }
  const iosSemanticRes = await executeLongPressAction({ elementId: 'ios-1', durationMs: 600 }, baseDeps({
    getResolvedElement: () => iosSemanticStored,
    getUITree: async () => ({ device: { platform: 'ios', id: 'sim-1', osVersion: '17', model: 'Simulator', simulator: true }, elements: [iosSemanticEl] } as UiTree),
    currentResolved: (elements) => ({ el: elements[0], index: 0 })
  }))
  assert.equal(iosSemanticRes.success, true)

  const unsupportedRes = await executeLongPressAction({ x: 50, y: 50, durationMs: 800, platform: 'ios', deviceId: 'phys-1' }, baseDeps({
    dispatch: async () => ({
      device: { platform: 'ios', id: 'phys-1', osVersion: '17', model: 'iPhone', simulator: false },
      success: false, x: 50, y: 50, duration_ms: 800,
      capabilities: { supported: false, platform: 'ios', target_kind: 'physical', reason: 'simulator-only' },
      failure_code: 'UNSUPPORTED_PLATFORM',
      retryable: false,
      error: 'simulator-only'
    })
  }))
  assert.equal(unsupportedRes.success, false)
  assert.equal(unsupportedRes.failure_code, 'UNSUPPORTED_PLATFORM')
  assert.equal(unsupportedRes.retryable, false)
  assert.equal(unsupportedRes.capabilities?.supported, false)
  assert.equal(unsupportedRes.capabilities?.target_kind, 'physical')
}

async function testNativeSubprocessAdapters() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-long-press-'))
  const logFile = path.join(tmpDir, 'calls.log')
  const fakeAdb = path.join(tmpDir, 'adb')
  const fakeIdb = path.join(tmpDir, 'idb')
  const fakeXcrun = path.join(tmpDir, 'xcrun')

  await fs.writeFile(fakeAdb, `#!/bin/sh
echo "adb:$*" >> "${logFile}"
case "$*" in
  *"getprop ro.build.version.release"*) echo "14" ;;
  *"getprop ro.product.model"*) echo "Pixel" ;;
  *"getprop ro.kernel.qemu"*) echo "1" ;;
  *"input swipe"*) sleep 0.01 ;;
esac
`, { mode: 0o755 })

  await fs.writeFile(fakeIdb, `#!/bin/sh
echo "idb:$*" >> "${logFile}"
if [ "$1" = "list-targets" ]; then
  echo '[]'
  exit 0
fi
if [ "$1" = "ui" ] && [ "$2" = "tap" ] && [ "$3" = "999" ]; then
  sleep 5
  exit 0
fi
if [ "$1" = "ui" ] && [ "$2" = "tap" ] && [ "$3" = "888" ]; then
  echo "SimulatorKit is required for HID interactions: missing framework" >&2
  exit 1
fi
exit 0
`, { mode: 0o755 })

  await fs.writeFile(fakeXcrun, `#!/bin/sh
if [ "$1" = "simctl" ] && [ "$2" = "list" ]; then
  echo '{"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-17-5":[{"udid":"SIM-UDID-1","name":"iPhone 15","state":"Booted"}]}}'
  exit 0
fi
if [ "$1" = "devicectl" ] && [ "$2" = "list" ]; then
  echo '{"result":{"devices":[{"identifier":"PHYS-UDID-1","hardwareProperties":{"udid":"PHYS-UDID-1","platform":"iOS","marketingName":"iPhone 16"},"deviceProperties":{"name":"My iPhone","osVersionNumber":"18.2"}}]}}'
  exit 0
fi
exit 0
`, { mode: 0o755 })

  const prevAdb = process.env.ADB_PATH
  const prevIdb = process.env.IDB_PATH
  const prevXcrun = process.env.XCRUN_PATH
  process.env.ADB_PATH = fakeAdb
  process.env.IDB_PATH = fakeIdb
  process.env.XCRUN_PATH = fakeXcrun

  try {
    const android = new AndroidInteract()
    const aRes = await android.longPress(150, 300, 850, 'emulator-5554', 2000)
    assert.equal(aRes.success, true)
    assert.equal(aRes.capabilities.target_kind, 'emulator')

    const ios = new iOSInteract()
    const iRes = await ios.longPress(200, 400, 800, 'SIM-UDID-1')
    assert.equal(iRes.success, true)
    assert.equal(iRes.capabilities.supported, true)
    assert.equal(iRes.capabilities.target_kind, 'simulator')

    const timeoutRes = await runWithBudget(120, () => ios.longPress(999, 400, 800, 'SIM-UDID-1'))
    assert.equal(timeoutRes.success, false)
    assert.equal(timeoutRes.failure_code, 'ACTION_TIMEOUT')
    assert.equal(timeoutRes.retryable, false)
    assert.match(timeoutRes.error ?? '', /timed out|timeout/i)

    const physicalRes = await ios.longPress(50, 50, 800, 'PHYS-UDID-1')
    assert.equal(physicalRes.success, false)
    assert.equal(physicalRes.failure_code, 'UNSUPPORTED_PLATFORM')
    assert.equal(physicalRes.retryable, false)
    assert.equal(physicalRes.capabilities.target_kind, 'physical')

    const simKitRes = await ios.longPress(888, 400, 800, 'SIM-UDID-1')
    assert.equal(simKitRes.success, false)
    assert.equal(simKitRes.failure_code, 'UNSUPPORTED_PLATFORM')
    assert.equal(simKitRes.retryable, false)
    assert.equal(simKitRes.capabilities.supported, false)

    const logContent = await fs.readFile(logFile, 'utf8')
    assert.match(logContent, /adb:-s emulator-5554 shell input swipe 150 300 150 300 850/)
    assert.match(logContent, /idb:ui tap 200 400 --duration 0.8 --udid SIM-UDID-1/)
  } finally {
    if (prevAdb === undefined) delete process.env.ADB_PATH; else process.env.ADB_PATH = prevAdb
    if (prevIdb === undefined) delete process.env.IDB_PATH; else process.env.IDB_PATH = prevIdb
    if (prevXcrun === undefined) delete process.env.XCRUN_PATH; else process.env.XCRUN_PATH = prevXcrun
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
}

function testAndroidLongClickableParsingAndCondition() {
  const parsed: UIElement[] = []
  traverseNode({
    '@_class': 'android.widget.FrameLayout',
    '@_clickable': 'false',
    '@_long-clickable': 'true',
    '@_enabled': 'true',
    '@_bounds': '[0,0][200,100]',
    node: {
      '@_class': 'android.widget.TextView',
      '@_text': 'Item',
      '@_clickable': 'false',
      '@_enabled': 'true',
      '@_bounds': '[10,10][190,90]'
    }
  }, parsed)
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].longClickable, true)
  assert.ok(parsed[0].semantic?.supported_actions?.includes('long_press'))

  const tapClickable = evaluateCondition(parsed as unknown as UiElement[], [{ el: parsed[1] as unknown as UiElement, idx: 1 }], 'clickable', undefined, true, 'tap')
  assert.equal(tapClickable.met, false)

  const lpClickable = evaluateCondition(parsed as unknown as UiElement[], [{ el: parsed[1] as unknown as UiElement, idx: 1 }], 'clickable', undefined, true, 'long_press')
  assert.equal(lpClickable.met, true)
  assert.equal(lpClickable.element?.idx, 0)

  const lpExists = evaluateCondition(parsed as unknown as UiElement[], [{ el: parsed[1] as unknown as UiElement, idx: 1 }], 'exists', undefined, true, 'long_press')
  assert.equal(lpExists.met, true)
  assert.equal(lpExists.element?.idx, 0)
}

testAndroidLongClickableParsingAndCondition()
await testExecuteLongPressAction()
await testNativeSubprocessAdapters()
console.log('PASS long-press unit tests (targeting, capability reporting, subprocess dispatch, timeout cleanup)')
