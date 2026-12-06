import { DeviceInfo } from "../../types.js"
import { promises as fsPromises } from 'fs'
import path from 'path'
export { findInPath, resolveAdbCmd, getAdbCmd, ensureAdbAvailable, getAdbArgs, getAdbTimeout, type SpawnOptionsWithTimeout, execAdb, spawnAdb } from './commands.js'
import { execAdb, getAdbCmd } from './commands.js'
import { installationFields, probeInstallation } from '../app-installation.js'
import { activeDeviceContext } from '../device-context.js'
import { rethrowBudgetExpired } from '../operation-budget.js'
export { type GradleEnvOverrides, mergeEnv, prepareGradle } from './gradle.js'
export { parseBounds, getCenter, parseBooleanAttr, parseNumberAttr, normalizeClassName, inferAndroidRole, buildAndroidSelectorConfidence, buildAndroidSelector, buildAndroidSemantic, isSliderLikeAndroid, extractAndroidState, traverseNode } from './ui-tree.js'
export { parseLogLine } from './logs.js'
export function getDeviceInfo(deviceId: string, metadata: Partial<DeviceInfo> = {}): DeviceInfo {
  return {
    platform: 'android',
    id: deviceId || 'default',
    osVersion: metadata.osVersion || '',
    model: metadata.model || '',
    simulator: metadata.simulator || false
  }
}

export async function getObservedAndroidDeviceMetadata(appId: string, deviceId?: string): Promise<DeviceInfo> {
  const resolved = activeDeviceContext()
  if (resolved?.platform === 'android' && (!deviceId || resolved.id === deviceId) && (resolved.osVersion || resolved.model)) {
    return { platform: 'android', id: resolved.id, osVersion: resolved.osVersion, model: resolved.model, simulator: !!resolved.simulator }
  }
  return getAndroidDeviceMetadata(appId, deviceId)
}

export async function getAndroidDeviceMetadata(appId: string, deviceId?: string): Promise<DeviceInfo> {
  try {
    // If no deviceId provided, try to auto-detect a single connected device
    let resolvedDeviceId = deviceId;
    if (!resolvedDeviceId) {
      try {
        const devicesOutput = await execAdb(['devices']);
        // Parse lines like: "<serial>\tdevice"
        const lines = devicesOutput.split('\n').map(l => l.trim()).filter(Boolean);
        const deviceLines = lines.slice(1) // skip header
          .map(l => l.split('\t'))
          .filter(parts => parts.length >= 2 && parts[1] === 'device')
          .map(parts => parts[0]);
        if (deviceLines.length === 1) {
          resolvedDeviceId = deviceLines[0];
        }
      } catch (e: unknown) {
        rethrowBudgetExpired(e)
        console.debug('[getAndroidDeviceMetadata] error detecting single device: ' + String(e))
      }
    }

    // Run these in parallel to avoid sequential timeouts
    const [osVersion, model, simOutput] = await Promise.all([
      execAdb(['shell', 'getprop', 'ro.build.version.release'], resolvedDeviceId).catch(e => { rethrowBudgetExpired(e); return '' }),
      execAdb(['shell', 'getprop', 'ro.product.model'], resolvedDeviceId).catch(e => { rethrowBudgetExpired(e); return '' }),
      execAdb(['shell', 'getprop', 'ro.kernel.qemu'], resolvedDeviceId).catch(e => { rethrowBudgetExpired(e); return '0' })
    ])

    const simulator = simOutput === '1'
    return { platform: 'android', id: resolvedDeviceId || 'default', osVersion, model, simulator }
  } catch (e: unknown) {
    rethrowBudgetExpired(e)
    console.debug('[getAndroidDeviceMetadata] failed to gather metadata: ' + String(e))
    return { platform: 'android', id: deviceId || 'default', osVersion: '', model: '', simulator: false }
  }
}

export async function findApk(dir: string): Promise<string | undefined> {
  const entries = await fsPromises.readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) {
      const found = await findApk(full)
      if (found) return found
    } else if (e.isFile() && full.endsWith('.apk')) {
      return full
    }
  }
  return undefined
}

export function parseAdbDeviceLine(line: string): { serial: string; adbState: string; isEmulatorSerial: boolean } | null {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith('List of devices') || trimmed.startsWith('*')) return null
  const match = trimmed.match(/^(\S+)\s+(no permissions(?:\s*\([^)]*\))?|\S+)/i)
  if (!match) return null
  const serial = match[1]
  const adbState = /^no permissions\b/i.test(match[2]) ? 'no permissions' : match[2]
  const isEmulatorSerial = /^emulator-\d+$/.test(serial) || /\bproduct:sdk(?:_|\b)/i.test(trimmed)
  return { serial, adbState, isEmulatorSerial }
}

export async function listAndroidDevices(appId?: string, targetDeviceId?: string): Promise<DeviceInfo[]> {
  try {
    const devicesOutput = await execAdb(['devices', '-l'])
    const parsed = devicesOutput.split('\n').map(parseAdbDeviceLine).filter((entry): entry is NonNullable<typeof entry> => entry !== null)

    const infos = await Promise.all(parsed.map(async ({ serial, adbState, isEmulatorSerial }) => {
      if (targetDeviceId && serial !== targetDeviceId) {
        return { platform: 'android', id: serial, state: adbState, osVersion: '', model: '', simulator: isEmulatorSerial } as DeviceInfo
      }
      if (adbState !== 'device') {
        const check = await probeInstallation(getAdbCmd(), serial, appId, 'android-current-user', false)
        return { platform: 'android', id: serial, state: adbState, osVersion: '', model: '', simulator: isEmulatorSerial, ...installationFields(check) } as DeviceInfo
      }
      try {
        const [osVersion, model, simOutput] = await Promise.all([
          execAdb(['shell', 'getprop', 'ro.build.version.release'], serial).catch(e => { rethrowBudgetExpired(e); return '' }),
          execAdb(['shell', 'getprop', 'ro.product.model'], serial).catch(e => { rethrowBudgetExpired(e); return '' }),
          execAdb(['shell', 'getprop', 'ro.kernel.qemu'], serial).catch(e => { rethrowBudgetExpired(e); return '0' })
        ])
        const simulator = simOutput === '1' || isEmulatorSerial
        const check = await probeInstallation(getAdbCmd(), serial, appId, 'android-current-user', true)
        return { platform: 'android', id: serial, state: adbState, osVersion, model, simulator, ...installationFields(check) } as DeviceInfo
      } catch (e: unknown) {
        rethrowBudgetExpired(e)
        const check = await probeInstallation(getAdbCmd(), serial, appId, 'android-current-user', false)
        return { platform: 'android', id: serial, state: adbState, osVersion: '', model: '', simulator: isEmulatorSerial, ...installationFields(check) } as DeviceInfo
      }
    }))

    return infos
  } catch (e: unknown) { rethrowBudgetExpired(e); console.debug('[listAndroidDevices] failed to list devices: ' + String(e)); return [] }
}

export const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export async function getScreenResolution(deviceId?: string): Promise<{ width: number; height: number }> {
  try {
    const output = await execAdb(['shell', 'wm', 'size'], deviceId);
    const match = output.match(/Physical size: (\d+)x(\d+)/);
    if (match) {
      return { width: parseInt(match[1]), height: parseInt(match[2]) };
    }
  } catch (e: unknown) { rethrowBudgetExpired(e); console.debug('[getScreenResolution] failed to detect screen resolution: ' + String(e)) }
  return { width: 0, height: 0 };
}
