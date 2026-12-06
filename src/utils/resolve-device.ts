import { checkDebuggerGuard } from '../debugger/guard.js'
import { bindEvidenceDevice } from '../observe/evidence.js'
import { retainConnectedDeviceSnapshots } from '../observe/snapshot-metadata.js'
import { measure } from './timing.js'
import { DeviceInfo } from "../types.js"
import { listAndroidDevices } from "./android/utils.js"
import { listIOSDevices } from "./ios/utils.js"
import { activeDeviceContext, currentResolvedDevice, isAmbiguousDeviceError, recordCapturedDevice, runWithDeviceContext, withCapturedDevice } from './device-context.js'
export { currentResolvedDevice, isAmbiguousDeviceError, withCapturedDevice }

export interface ResolveOptions {
  platform: "android" | "ios"
  appId?: string
  prefer?: "physical" | "emulator"
  deviceId?: string
}

function parseNumericVersion(v: string): number {
  if (!v) return 0
  const m = v.match(/(\d+)(?:[\.\-](\d+))?/)
  if (!m) return 0
  const major = parseInt(m[1], 10) || 0
  const minor = parseInt(m[2] || "0", 10) || 0
  return major + minor / 100
}

let androidDeviceLister = listAndroidDevices
let iosDeviceLister = listIOSDevices

export function _setDeviceListersForTests(overrides: {
  listAndroidDevices?: typeof listAndroidDevices
  listIOSDevices?: typeof listIOSDevices
}) {
  if (overrides.listAndroidDevices) androidDeviceLister = overrides.listAndroidDevices
  if (overrides.listIOSDevices) iosDeviceLister = overrides.listIOSDevices
}

export function _resetDeviceListersForTests() {
  androidDeviceLister = listAndroidDevices
  iosDeviceLister = listIOSDevices
}

export async function listDevices(platform?: "android" | "ios", appId?: string, targetDeviceId?: string): Promise<DeviceInfo[]> {
  if (!platform || platform === "android") {
    const android = await androidDeviceLister(appId, targetDeviceId)
    if (platform === "android") return android
    const ios = await iosDeviceLister(appId)
    return [...android, ...ios]
  }
  return iosDeviceLister(appId)
}

export function withResolvedDevice<T>(device: DeviceInfo, operation: () => Promise<T>): Promise<T> {
  bindEvidenceDevice(device)
  return runWithDeviceContext(device, operation)
}

export async function resolveTargetDevice(opts: ResolveOptions): Promise<DeviceInfo> {
  checkDebuggerGuard()
  const device = await resolveDevice(opts)
  recordCapturedDevice(device)
  bindEvidenceDevice(device)
  return device
}

async function resolveDevice(opts: ResolveOptions): Promise<DeviceInfo> {
  const { platform, appId, prefer, deviceId } = opts
  const current = activeDeviceContext()
  if (current && current.platform === platform && (!deviceId || current.id === deviceId)) return current
  const devices = await measure('device_resolution_ms', () => listDevices(platform, appId, deviceId))
  retainConnectedDeviceSnapshots(platform, devices.map(device => device.id))

  // During unit tests (no adb/xcrun available), provide a lightweight mock device so
  // the observe/interact unit tests can run without real devices.
  if ((!devices || devices.length === 0) && (process.env.NODE_ENV === 'test' || process.env.MCP_TEST_MOCK_DEVICES === '1')) {
    return { id: 'mock', platform: platform || 'android', osVersion: '12', model: 'Pixel', simulator: true } as DeviceInfo
  }

  if (deviceId) {
    const found = devices.find(d => d.id === deviceId)
    if (!found) throw new Error(`Device '${deviceId}' not found for platform ${platform}`)
    if (platform === 'android' && found.state && found.state !== 'device') {
      throw new Error(`Device '${deviceId}' is ${found.state} for platform ${platform}`)
    }
    return found
  }

  return selectDevice(devices, platform, appId, prefer)
}

function selectDevice(devices: DeviceInfo[], platform: string, appId?: string, prefer?: ResolveOptions['prefer']): DeviceInfo {
  let candidates = devices.slice()
  const nonOnline = platform === 'android' ? candidates.filter(d => d.state && d.state !== 'device') : []
  if (platform === 'android') candidates = candidates.filter(d => !d.state || d.state === 'device')

  if (prefer === "physical") candidates = candidates.filter(d => !d.simulator)
  if (prefer === "emulator") candidates = candidates.filter(d => d.simulator)

  if (candidates.length === 0 && nonOnline.length > 0) {
    throw new Error(`No online Android devices available (${nonOnline.map(d => `${d.id}: ${d.state}`).join(', ')})`)
  }

  if (appId) {
    const installed = candidates.filter(d => d.appInstallation ? d.appInstallation.status === 'installed' && d.appInstallation.appId === appId && d.appInstallation.deviceId === d.id : d.appInstalled === true)
    if (installed.length > 0) candidates = installed
  }

  if (candidates.length === 1) return candidates[0]

  if (candidates.length > 1) {
    // Prefer booted iOS simulators if present; Android requires explicit disambiguation.
    if (platform === 'ios') {
      if (!prefer) {
        const physical = candidates.filter(d => !d.simulator)
        if (physical.length === 1) return physical[0]
        if (physical.length > 1) candidates = physical
      }
      const booted = candidates.filter((d: DeviceInfo) => !!d.booted)
      if (booted.length === 1) return booted[0]
      if (booted.length > 1) return booted[0]
      candidates.sort((a, b) => parseNumericVersion(b.osVersion) - parseNumericVersion(a.osVersion))
      if (candidates.length > 1 && parseNumericVersion(candidates[0].osVersion) > parseNumericVersion(candidates[1].osVersion)) {
        return candidates[0]
      }
    }

    const list = candidates.map(d => ({ id: d.id, platform: d.platform, osVersion: d.osVersion, model: d.model, simulator: d.simulator, appInstalled: d.appInstalled, appInstallation: d.appInstallation }))
    const err = Object.assign(new Error(`Multiple matching devices found: ${JSON.stringify(list, null, 2)}`), { devices: list })
    throw err
  }

  throw new Error(`No devices found for platform ${platform}`)
}
