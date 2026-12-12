import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { getSystemStatus } from '../../../src/system/index.js'
import { isDeviceUnavailable } from '../../../src/observe/readiness.js'
import { listAndroidDevices } from '../../../src/utils/android/utils.js'
import { resolveTargetDevice } from '../../../src/utils/resolve-device.js'
import { resolveCleanupFailure } from '../../device/automated/latency/end-to-end-report.js'

async function run() {
  const dir = mkdtempSync(path.join(tmpdir(), 'mcp-interruption-status-'))
  const adbPath = path.join(dir, 'adb')
  const emulatorPath = path.join(dir, 'emulator')
  const adbCallsFile = path.join(dir, 'adb-calls.log')
  const savedEnv = {
    ADB_PATH: process.env.ADB_PATH,
    EMULATOR_PATH: process.env.EMULATOR_PATH,
    FAKE_ADB_DEVICES: process.env.FAKE_ADB_DEVICES,
    FAKE_ADB_DEVICES_FAIL: process.env.FAKE_ADB_DEVICES_FAIL,
    FAKE_AVDS: process.env.FAKE_AVDS,
    MOBILE_DEBUG_MCP_HOST_OS: process.env.MOBILE_DEBUG_MCP_HOST_OS
  }

  writeFileSync(adbPath, `#!/usr/bin/env node
const fs = require('fs')
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(adbCallsFile)}, JSON.stringify(args) + '\\n')
if (args[0] === '--version') {
  console.log('Android Debug Bridge version 1.0.41')
  process.exit(0)
}
if (args[0] === 'devices') {
  if (process.env.FAKE_ADB_DEVICES_FAIL === '1') {
    console.error('adb: failed to talk to daemon')
    process.exit(1)
  }
  console.log(process.env.FAKE_ADB_DEVICES || 'List of devices attached')
  process.exit(0)
}
// Real adb rejects unscoped logcat when >1 row exists in adb devices
const rows = (process.env.FAKE_ADB_DEVICES || '').split('\\n').map(l => l.trim()).filter(l => l && !l.startsWith('List of devices'))
if (args[0] === 'logcat') {
  if (rows.length > 1) {
    console.error('adb: more than one device/emulator')
    process.exit(1)
  }
  console.log('I/ActivityManager: ok')
  process.exit(0)
}
if (args[0] === '-s' && args[2] === 'logcat') {
  const target = rows.find(r => r.startsWith(args[1] + '\\t') || r.startsWith(args[1] + ' '))
  if (!target || !/\\sdevice(\\s|$)/.test(target)) {
    console.error('adb: device offline')
    process.exit(1)
  }
  console.log('I/ActivityManager: scoped ok')
  process.exit(0)
}
if (args[0] === '-s' && args[2] === 'shell' && args[3] === 'getprop') {
  const target = rows.find(r => r.startsWith(args[1] + '\\t') || r.startsWith(args[1] + ' '))
  if (!target || !/\\sdevice(\\s|$)/.test(target)) {
    console.error('UNEXPECTED_OFFLINE_GETPROP:' + args[1])
    process.exit(1)
  }
  if (args[4] === 'ro.build.version.release') console.log('16')
  else if (args[4] === 'ro.product.model') console.log(args[1].startsWith('emulator-') || args[1] === '127.0.0.1:5555' ? 'sdk_gphone64_arm64' : 'Pixel 9 Pro')
  else if (args[4] === 'ro.kernel.qemu') console.log(args[1].startsWith('emulator-') || args[1] === '127.0.0.1:5555' ? '1' : '0')
  process.exit(0)
}
console.log('OK')
`)
  chmodSync(adbPath, 0o755)

  writeFileSync(emulatorPath, `#!/usr/bin/env node
if (process.argv[2] === '-list-avds') {
  process.stdout.write(process.env.FAKE_AVDS ?? '')
  process.exit(0)
}
process.exit(1)
`)
  chmodSync(emulatorPath, 0o755)

  try {
    process.env.ADB_PATH = adbPath
    process.env.EMULATOR_PATH = emulatorPath
    process.env.MOBILE_DEBUG_MCP_HOST_OS = 'linux'

    // 1. Multi-device online (physical Pixel + emulator-5554): scoped logcat succeeds and AVDs/devices reported
    writeFileSync(adbCallsFile, '')
    process.env.FAKE_ADB_DEVICES = [
      'List of devices attached',
      'pixel-wireless\tdevice product:caiman model:Pixel_9_Pro',
      'emulator-5554\tdevice product:sdk_gphone64_arm64 model:sdk_gphone64_arm64'
    ].join('\n')
    process.env.FAKE_AVDS = 'INFO    | Storing crashdata in: /tmp\nPixel_9_Pro\n'

    const multiReady: any = await getSystemStatus()
    assert.equal(multiReady.logsAvailable, true, JSON.stringify(multiReady))
    assert.equal(multiReady.android.status, 'ready', JSON.stringify(multiReady.android))
    assert.deepEqual(multiReady.android.avds, {
      available: true,
      configured: ['Pixel_9_Pro'],
      runningSerials: ['emulator-5554']
    })
    assert.deepEqual(multiReady.android.devices, [
      { id: 'pixel-wireless', state: 'connected', adbState: 'device', simulator: false },
      { id: 'emulator-5554', state: 'connected', adbState: 'device', simulator: true }
    ])

    // 2. Stopped emulator with retained AVD on disk vs deleted AVD
    process.env.FAKE_ADB_DEVICES = 'List of devices attached\n'
    process.env.FAKE_AVDS = 'Pixel_9_Pro\n'
    const stoppedRetained: any = await getSystemStatus()
    assert.equal(stoppedRetained.android.status, 'partially_ready')
    assert.deepEqual(stoppedRetained.android.avds, { available: true, configured: ['Pixel_9_Pro'], runningSerials: [] })
    assert.match(stoppedRetained.android.failures[0].remediation[0], /Configured AVD\(s\) retained on disk \(Pixel_9_Pro\)/)

    process.env.FAKE_AVDS = ''
    const deletedAvd: any = await getSystemStatus()
    assert.deepEqual(deletedAvd.android.avds, { available: true, configured: [], runningSerials: [] })
    assert.match(deletedAvd.android.failures[0].remediation[0], /^Start an emulator or connect a device/)

    // 3. Offline emulator alongside online physical phone: skips offline getprop, preserves simulator:true, blocks offline selection
    writeFileSync(adbCallsFile, '')
    process.env.FAKE_ADB_DEVICES = [
      'List of devices attached',
      'pixel-wireless\tdevice product:caiman model:Pixel_9_Pro',
      'emulator-5554\toffline product:sdk_gphone64_arm64'
    ].join('\n')
    process.env.FAKE_AVDS = 'Pixel_9_Pro\n'

    const partialOffline: any = await getSystemStatus()
    assert.equal(partialOffline.logsAvailable, true, 'scoped logcat on online device must still succeed when another device is offline')
    assert.equal(partialOffline.android.status, 'partially_ready')
    assert.deepEqual(partialOffline.android.devices, [
      { id: 'pixel-wireless', state: 'connected', adbState: 'device', simulator: false },
      { id: 'emulator-5554', state: 'offline', adbState: 'offline', simulator: true }
    ])

    writeFileSync(adbCallsFile, '')
    const listed = await listAndroidDevices('com.example.app')
    const offlineEntry = listed.find(d => d.id === 'emulator-5554')
    assert.ok(offlineEntry)
    assert.equal(offlineEntry.state, 'offline')
    assert.equal(offlineEntry.simulator, true, 'offline emulator-* must retain simulator:true without getprop')
    assert.equal(offlineEntry.appInstallation?.status, 'unknown')
    const calls = readFileSync(adbCallsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[])
    assert.equal(calls.some(args => args[0] === '-s' && args[1] === 'emulator-5554'), false, 'must not run getprop/pm on offline emulator')

    await assert.rejects(() => resolveTargetDevice({ platform: 'android', deviceId: 'emulator-5554' }), /Device 'emulator-5554' is offline/)
    await assert.rejects(() => resolveTargetDevice({ platform: 'android', prefer: 'emulator' }), /No online Android devices available \(emulator-5554: offline\)/)

    // 3b. Two-token "no permissions (...)" ADB state, TCP sdk_gphone emulator serial, and failed adb devices -l discovery
    process.env.FAKE_ADB_DEVICES = [
      'List of devices attached',
      'usb-phone\tno permissions (user in plugdev group; are your udev rules wrong?)',
      '127.0.0.1:5555\tdevice product:sdk_gphone64_arm64 model:sdk_gphone64_arm64'
    ].join('\n')
    const noPermStatus: any = await getSystemStatus()
    assert.deepEqual(noPermStatus.android.devices, [
      { id: 'usb-phone', state: 'degraded', adbState: 'no permissions', simulator: false },
      { id: '127.0.0.1:5555', state: 'connected', adbState: 'device', simulator: true }
    ])
    assert.deepEqual(noPermStatus.android.avds.runningSerials, ['127.0.0.1:5555'])
    for (const capability of ['install_app', 'launch_app', 'ui_interaction', 'screenshot']) {
      assert.equal(noPermStatus.android.capabilities[capability].availability, true, capability)
    }
    const listedNoPerm = await listAndroidDevices()
    assert.equal(listedNoPerm.find(d => d.id === 'usb-phone')?.state, 'no permissions')
    assert.equal(listedNoPerm.find(d => d.id === '127.0.0.1:5555')?.simulator, true)
    let noPermErr: unknown
    await assert.rejects(async () => {
      try { await resolveTargetDevice({ platform: 'android', deviceId: 'usb-phone' }) }
      catch (e) { noPermErr = e; throw e }
    }, /Device 'usb-phone' is no permissions/)
    assert.equal(isDeviceUnavailable(noPermErr), true)

    process.env.FAKE_ADB_DEVICES_FAIL = '1'
    process.env.FAKE_AVDS = 'Pixel_9_Pro\n'
    const failedDiscovery: any = await getSystemStatus()
    assert.equal(failedDiscovery.android.avds.runningSerials, null, 'failed adb devices -l must report runningSerials: null rather than []')
    assert.equal(failedDiscovery.android.failures.some((f: any) => f.code === 'DEVICE_DISCOVERY_FAILED'), true)
    assert.equal(failedDiscovery.android.failures.some((f: any) => f.code === 'DEVICE_NOT_FOUND'), false)
    delete process.env.FAKE_ADB_DEVICES_FAIL

    // 4. Latency harness resolveCleanupFailure behavioral checks + end-to-end.ts smoke prerequisite check
    assert.deepEqual(resolveCleanupFailure('INTERRUPTED', { server: true, fixture: false }), {
      fatal: 'INTERRUPTED',
      cleanupError: 'CLEANUP_FAILED'
    })
    assert.deepEqual(resolveCleanupFailure('TRANSPORT_OR_RESPONSE_FAILED', { server: false, fixture: true }), {
      fatal: 'TRANSPORT_OR_RESPONSE_FAILED',
      cleanupError: 'CLEANUP_FAILED'
    })
    assert.deepEqual(resolveCleanupFailure(undefined, { server: true, fixture: false }), {
      fatal: 'CLEANUP_FAILED',
      cleanupError: 'CLEANUP_FAILED'
    })
    assert.deepEqual(resolveCleanupFailure('INTERRUPTED', { server: true, fixture: true }), {
      fatal: 'INTERRUPTED',
      cleanupError: undefined
    })
    const smokeJsonPath = 'docs/benchmarks/end-to-end-latency/smoke.json'
    const smokeMdPath = 'docs/benchmarks/end-to-end-latency/smoke.md'
    const origSmokeJson = readFileSync(smokeJsonPath)
    const origSmokeMd = readFileSync(smokeMdPath)
    try {
      const missingEmuRun = spawnSync(process.execPath, ['--import', 'tsx', 'test/device/automated/latency/end-to-end.ts', '--smoke'], {
        env: { ...process.env, LATENCY_DEVICE_ID: 'emulator-5598', FAKE_ADB_DEVICES: 'List of devices attached\n', PATH: `${dir}:${process.env.PATH ?? ''}` },
        encoding: 'utf8',
        timeout: 15000
      })
      assert.notEqual(missingEmuRun.status, 0)
      const writtenSmoke = JSON.parse(readFileSync(smokeJsonPath, 'utf8'))
      assert.equal(writtenSmoke.fatal, 'PREREQUISITE_OR_CLEANUP_FAILED')
    } finally {
      writeFileSync(smokeJsonPath, origSmokeJson)
      writeFileSync(smokeMdPath, origSmokeMd)
    }

    console.log('PASS Spec 038 Android multi-device status, AVD inventory, offline target guards, and harness failure retention')
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    rmSync(dir, { recursive: true, force: true })
  }
}

run().catch(error => {
  console.error(error)
  process.exitCode = 1
})
