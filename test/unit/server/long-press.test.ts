import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv'
import { longPressControlsSchema, LONG_PRESS_DEFAULT_DURATION_MS } from '../../../src/contracts/target.js'
import { toolDefinitions } from '../../../src/server/tool-definitions.js'
import { handleToolCall } from '../../../src/server/handlers/tool-handlers.js'
import { ToolsInteract } from '../../../src/interact/index.js'
import * as Observe from '../../../src/observe/index.js'
import { debuggerSessions } from '../../../src/debugger/sessions.js'
import { beforeInputDispatch } from '../../../src/interact/conditional-action.js'

function testSchemaValidation() {
  const defaultCoord = longPressControlsSchema.safeParse({ x: 10, y: 20 })
  assert.equal(defaultCoord.success, true)
  if (defaultCoord.success) assert.equal(defaultCoord.data.durationMs, LONG_PRESS_DEFAULT_DURATION_MS)

  assert.equal(longPressControlsSchema.safeParse({}).success, false)
  assert.equal(longPressControlsSchema.safeParse({ x: 10 }).success, false)
  assert.equal(longPressControlsSchema.safeParse({ elementId: 'e1', x: 10, y: 20 }).success, false)
  assert.equal(longPressControlsSchema.safeParse({ selector: { text: 'Ok' }, x: 10, y: 20 }).success, false)
  assert.equal(longPressControlsSchema.safeParse({ elementId: 'e1', waitFor: { timeoutMs: 500 } }).success, false)
  assert.equal(longPressControlsSchema.safeParse({ x: 10, y: 20, durationMs: 299 }).success, false)
  assert.equal(longPressControlsSchema.safeParse({ x: 10, y: 20, durationMs: 5001 }).success, false)
  assert.equal(longPressControlsSchema.safeParse({ x: 10, y: 20, durationMs: 500.5 }).success, false)

  const ajv = new AjvJsonSchemaValidator()
  const schema = toolDefinitions.find(t => t.name === 'long_press')!.inputSchema
  const validate = ajv.getValidator(schema)
  assert.equal(validate({ selector: { text: 'Ok' }, waitFor: { timeoutMs: 500 } }).valid, true)
  assert.equal(validate({ x: 1, y: 1, waitFor: { timeoutMs: 500 } }).valid, false)
  assert.equal(validate({ elementId: 'e1', waitFor: { timeoutMs: 500 } }).valid, false)
}

async function testServerIntegration() {
  const originalLongPressHandler = ToolsInteract.longPressHandler
  const originalGetUITreeHandler = Observe.ToolsObserve.getUITreeHandler
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-srv-lp-'))
  const fakeAdb = path.join(tmpDir, 'adb')
  await fs.writeFile(fakeAdb, `#!/bin/sh
case "$*" in
  *"devices -l"*)
    echo "List of devices attached"
    echo "emu-1 device product:sdk model:Pixel transport_id:1"
    ;;
  *"getprop ro.build.version.release"*) echo "14" ;;
  *"getprop ro.product.model"*) echo "Pixel" ;;
  *"getprop ro.kernel.qemu"*) echo "1" ;;
esac
`, { mode: 0o755 })
  const fakeXcrun = path.join(tmpDir, 'xcrun')
  await fs.writeFile(fakeXcrun, `#!/bin/sh
if [ "$1" = "simctl" ] && [ "$2" = "list" ]; then
  echo '{"devices":{}}'
  exit 0
fi
if [ "$1" = "devicectl" ] && [ "$2" = "list" ]; then
  echo '{"result":{"devices":[{"identifier":"PHYS-UDID-1","hardwareProperties":{"udid":"PHYS-UDID-1","platform":"iOS","marketingName":"iPhone 16"},"deviceProperties":{"name":"My iPhone","osVersionNumber":"18.2"}}]}}'
  exit 0
fi
exit 0
`, { mode: 0o755 })
  const prevAdb = process.env.ADB_PATH
  const prevXcrun = process.env.XCRUN_PATH
  process.env.ADB_PATH = fakeAdb
  process.env.XCRUN_PATH = fakeXcrun

  try {
    let calledWith: unknown = null
    ToolsInteract.longPressHandler = async (input) => {
      calledWith = input
      return {
        action_id: 'act-1',
        timestamp: new Date().toISOString(),
        action_type: 'long_press',
        lifecycle_state: 'pending_verification',
        source_module: 'interact',
        device: { platform: 'android', id: 'emu-1', osVersion: '14', model: 'Pixel', simulator: true },
        target: { selector: { x: input.x, y: input.y, durationMs: input.durationMs }, resolved: null },
        success: true,
        trace: { action_id: 'act-1', steps: [] },
        duration_ms: input.durationMs,
        capabilities: { supported: true, platform: 'android', target_kind: 'emulator' },
        ui_fingerprint_before: 'fp_before',
        ui_fingerprint_after: 'fp_after'
      }
    }

    const compactRes = await handleToolCall('long_press', { x: 100, y: 200, responseMode: 'compact', platform: 'android', deviceId: 'emu-1' })
    const compactPayload = JSON.parse(compactRes.content[0].text)
    assert.equal(compactPayload.action_type, 'long_press')
    assert.equal(compactPayload.success, true)
    assert.equal((calledWith as { durationMs: number }).durationMs, 800)

    const invalidRes = await handleToolCall('long_press', { x: 100, y: 200, durationMs: 100 })
    const invalidPayload = JSON.parse(invalidRes.content[0].text)
    assert.equal(invalidPayload.error?.tool, 'long_press')
    assert.match(invalidPayload.error?.message ?? '', /INVALID_ARGUMENT/)

    let dispatchedDuringCondition = false
    ToolsInteract.longPressHandler = async () => {
      await beforeInputDispatch('android', 'emu-1')
      dispatchedDuringCondition = true
      throw new Error('should not dispatch on precondition mismatch')
    }
    Observe.ToolsObserve.getUITreeHandler = async () => ({
      device: { platform: 'android', id: 'emu-1', osVersion: '14', model: 'Pixel', simulator: true },
      elements: [],
      snapshot_session_id: 'wrong-session',
      snapshot_revision: 1,
      captured_at_ms: Date.now(),
      resolution: { width: 1080, height: 1920 }
    })
    const precondRes = await handleToolCall('long_press', {
      x: 100, y: 200, platform: 'android', deviceId: 'emu-1',
      expectedState: { snapshotSessionId: 'expected-session', snapshotRevision: 1 }
    })
    const precondPayload = JSON.parse(precondRes.content[0].text)
    assert.equal(precondPayload.success, false)
    assert.equal(precondPayload.dispatch_started, false)
    assert.equal(dispatchedDuringCondition, false)
    assert.ok(['PRECONDITION_FAILED', 'PRECONDITION_UNAVAILABLE'].includes(precondPayload.failure_code))

    const sessionsMap = (debuggerSessions as unknown as { sessions: Map<string, unknown> }).sessions
    sessionsMap.set('pause-test', {
      id: 'pause-test', device: 'emu-1', target: { package_name: 'com.example' }, state: 'paused',
      cleanup: { status: 'not_needed' },
      created: Date.now(), activity: Date.now(), pausedAt: Date.now(), stop: { stop_id: 'stop-1', thread_id: 'main' }
    })
    try {
      const pausedRes = await handleToolCall('long_press', { x: 100, y: 200, platform: 'android', deviceId: 'emu-1' })
      const pausedPayload = JSON.parse(pausedRes.content[0].text)
      assert.equal(pausedPayload.success, false)
      assert.equal(pausedPayload.failure_code, 'DEBUGGER_PAUSED')
      assert.equal(pausedPayload.dispatch_started, false)
    } finally {
      sessionsMap.delete('pause-test')
    }

    const physCompact = await handleToolCall('long_press', {
      platform: 'ios', deviceId: 'PHYS-UDID-1', x: 10, y: 20, verificationMode: 'none', responseMode: 'compact'
    })
    const physPayload = JSON.parse(physCompact.content[0].text)
    assert.equal(physPayload.success, false)
    assert.equal(physPayload.failure_code, 'UNSUPPORTED_PLATFORM')
    assert.equal(physPayload.retryable, false)
    assert.equal(physPayload.dispatch_started, false)
  } finally {
    if (prevAdb === undefined) delete process.env.ADB_PATH; else process.env.ADB_PATH = prevAdb
    if (prevXcrun === undefined) delete process.env.XCRUN_PATH; else process.env.XCRUN_PATH = prevXcrun
    ToolsInteract.longPressHandler = originalLongPressHandler
    Observe.ToolsObserve.getUITreeHandler = originalGetUITreeHandler
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
}

testSchemaValidation()
await testServerIntegration()
console.log('PASS server long_press unit tests (schema, compact mode, expectedState, debugger pause guard)')
