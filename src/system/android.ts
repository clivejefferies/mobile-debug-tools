import { probeInstallation, validAppId, type AppInstallation } from '../utils/app-installation.js'
import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { ensureAdbAvailable, parseAdbDeviceLine } from '../utils/android/utils.js'
import type { AvdInventory } from './model.js'

export interface AndroidTargetEntry {
  id: string
  adbState: string
  available: boolean
  simulator: boolean
}

export async function checkAndroid() {
  const issues: string[] = []
  let adbAvailable = false
  let adbVersion = ''
  let devices = 0
  let deviceStates = ''
  let deviceDiscoverySucceeded = false
  let logsAvailable = false
  let envValid = false
  let appInstalled: boolean | undefined = undefined
  let appInstallations: AppInstallation[] = []
  let targets: AndroidTargetEntry[] = []
  let avds: AvdInventory = { available: false, configured: [], runningSerials: null }

  try {
    const adbCheck = ensureAdbAvailable()
    const adbCmd = adbCheck.adbCmd || 'adb'
    adbAvailable = !!adbCheck.ok
    adbVersion = (adbCheck.version || '').toString().split('\n')[0]
    if (!adbAvailable) issues.push('ADB not available')

    if (adbAvailable) {
      try {
        const out = execFileSync(adbCmd, ['devices', '-l'], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).toString()
        const state = parseDevices(out, issues)
        targets = state.targets
        devices = state.devices; deviceStates = state.deviceStates
        deviceDiscoverySucceeded = true
      } catch (e: unknown) { console.debug('[get_system_status] adb devices failed: ' + String(e)); issues.push('Failed to list Android devices') }
    }

    if (adbAvailable) logsAvailable = probeAndroidLogAccess(adbCmd, targets, issues)

    const sdkRoot = process.env.ANDROID_SDK_ROOT || process.env.ANDROID_HOME
    envValid = !!sdkRoot || (adbAvailable === true && !!(adbCheck.adbCmd && adbCheck.adbCmd !== 'adb'))
    if (!envValid) issues.push('ANDROID_SDK_ROOT/ANDROID_HOME missing and adb not found in PATH')

    avds = probeAndroidAvds(adbCmd, sdkRoot, targets, deviceDiscoverySucceeded)

    const pkg = process.env.MCP_TARGET_PACKAGE || process.env.MCP_TARGET_APP_ID
    appInstallations = await Promise.all(targets.map(target => probeInstallation(adbCmd, target.id, pkg, 'android-current-user', adbAvailable && target.available)))
    reportInstallations(appInstallations, pkg, issues)
    appInstalled = installationSummary(appInstallations)
  } catch (e: unknown) { console.debug('[get_system_status] adb availability check failed: ' + String(e)); issues.push('ADB check failed') }

  return { adbAvailable, adbVersion, devices, deviceStates, deviceDiscoverySucceeded, logsAvailable, envValid, appInstalled, appInstallations, targets, avds, issues }
}

function probeAndroidLogAccess(adbCmd: string, targets: AndroidTargetEntry[], issues: string[]): boolean {
  const onlineTargets = targets.filter(target => target.available).sort((a, b) => Number(b.simulator) - Number(a.simulator))
  if (onlineTargets.length === 0) return false
  let lastError: unknown = null
  for (const candidate of onlineTargets) {
    try {
      const logArgs = targets.length > 1 ? ['-s', candidate.id, 'logcat', '-d', '-t', '1'] : ['logcat', '-d', '-t', '1']
      const out = execFileSync(adbCmd, logArgs, { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).toString()
      if (out) return true
    } catch (e: unknown) { lastError = e }
  }
  issues.push('Log access failed')
  if (lastError) console.debug('[get_system_status] logcat check failed: ' + String(lastError))
  return false
}

function parseDevices(out: string, issues: string[]) {
  const stateCounts: Record<string, number> = {}
  const targets: AndroidTargetEntry[] = []
  for (const line of out.split('\n')) {
    const parsed = parseAdbDeviceLine(line)
    if (!parsed) continue
    stateCounts[parsed.adbState] = (stateCounts[parsed.adbState] || 0) + 1
    targets.push({ id: parsed.serial, adbState: parsed.adbState, available: parsed.adbState === 'device', simulator: parsed.isEmulatorSerial })
  }
  const devices = targets.length
  const parts = Object.entries(stateCounts).map(([k, v]) => `${v} ${k}`)
  const deviceStates = parts.join(', ')
  if (devices === 0) issues.push('No Android devices connected')
  if (stateCounts['unauthorized']) issues.push(`${stateCounts['unauthorized']} device(s) unauthorized`)
  if (stateCounts['offline']) issues.push(`${stateCounts['offline']} device(s) offline`)
  if (stateCounts['no permissions']) issues.push(`${stateCounts['no permissions']} device(s) no permissions`)
  return { devices, deviceStates, targets }
}

function probeAndroidAvds(adbCmd: string, sdkRoot: string | undefined, targets: AndroidTargetEntry[], deviceDiscoverySucceeded: boolean): AvdInventory {
  const runningSerials = deviceDiscoverySucceeded ? targets.filter(target => target.simulator).map(target => target.id) : null
  const exe = process.platform === 'win32' ? 'emulator.exe' : 'emulator'
  const explicit = process.env.EMULATOR_PATH
  const candidates = explicit !== undefined
    ? (explicit.trim() ? [explicit.trim()] : [])
    : [
      ...(sdkRoot ? [path.join(sdkRoot, 'emulator', exe)] : []),
      ...(path.basename(path.dirname(adbCmd)) === 'platform-tools' ? [path.join(path.dirname(path.dirname(adbCmd)), 'emulator', exe)] : []),
      exe
    ]
  for (const candidate of candidates) {
    if (candidate !== exe && !fs.existsSync(candidate)) continue
    try {
      const out = execFileSync(candidate, ['-list-avds'], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).toString()
      const configured = out.split(/\r?\n/).map(line => line.trim()).filter(line => Boolean(line) && !/^(?:INFO|WARNING|ERROR)\s*\|/i.test(line))
      return { available: true, configured, runningSerials }
    } catch { /* try next candidate */ }
  }
  return { available: false, configured: [], runningSerials }
}

function installationSummary(checks: AppInstallation[]) {
  return checks.length === 1 && checks[0].status !== 'unknown' ? checks[0].status === 'installed' : undefined
}
function reportInstallations(checks: AppInstallation[], pkg: string | undefined, issues: string[]) {
  if (pkg !== undefined && !validAppId(pkg)) issues.push('Invalid target app identifier')
  for (const check of checks) {
    if (check.status === 'absent') issues.push(`App ${check.appId} not installed on device ${check.deviceId}`)
    if (check.status === 'unknown' && check.reason !== 'APP_ID_NOT_PROVIDED') issues.push(`Installation check unavailable on device ${check.deviceId}: ${check.reason}`)
  }
}
