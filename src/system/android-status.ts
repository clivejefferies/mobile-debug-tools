import { checkAndroid } from './android.js'
import { resolveAdbCmd } from '../utils/android/utils.js'
import type { PlatformStatus, DiagnosticFailure, PlatformEntry } from './model.js'
import { makeFailure, makeToolEntry, describeAdbDiscovery } from './probes.js'

export function buildAndroidPlatform(android: Awaited<ReturnType<typeof checkAndroid>>, hostSupported: boolean): PlatformEntry {
  const resolvedAdbCmd = resolveAdbCmd()
  const adbDiscovery = describeAdbDiscovery(resolvedAdbCmd)
  const adbTool = makeToolEntry(
    resolvedAdbCmd,
    adbDiscovery.discoverySource,
    android.adbVersion || null,
    android.adbAvailable ? 'valid' : 'invalid'
  )

  const adbAvailable = !!android.adbAvailable
  const deviceIssues = android.issues.filter((issue) => /unauthorized|offline|no permissions|Failed to list Android devices|No Android devices connected/i.test(issue))
  const { envFailure, adbFailure, deviceFailure, diagnosticFailures } = androidFailures(android, adbAvailable, adbDiscovery)
  const status: PlatformStatus = !hostSupported
    ? 'unsupported'
    : !adbAvailable
      ? 'unavailable'
      : (android.devices === 0 || deviceIssues.length > 0 || !android.logsAvailable || !android.envValid)
        ? 'partially_ready'
        : 'ready'

  const deviceEntries = android.targets.map(target => ({
    id: target.id,
    state: target.adbState === 'device' ? 'connected' : target.adbState === 'offline' ? 'offline' : target.adbState === 'unauthorized' ? 'unauthorized' : 'degraded',
    adbState: target.adbState,
    simulator: target.simulator
  }))

  const onlineCount = android.targets.filter(target => target.available).length
  const installAvailable = adbAvailable && onlineCount > 0 && deviceIssues.length === 0
  const logAvailable = adbAvailable && android.logsAvailable

  return {
    status,
    tools: {
      adb: adbTool
    },
    providers: {
      adb: { available: adbAvailable, selected: true, tool: 'adb' },
      jdwp: { available: false, selected: false, tool: 'adb', probeRequired: 'get_debugger_capabilities' }
    },
    capabilities: androidCapabilities(adbAvailable, installAvailable, logAvailable, diagnosticFailures, deviceFailure, adbFailure, envFailure),
    devices: deviceEntries,
    avds: android.avds,
    failures: diagnosticFailures
  }
}

function androidFailures(android: Awaited<ReturnType<typeof checkAndroid>>, adbAvailable: boolean, adbDiscovery: ReturnType<typeof describeAdbDiscovery>) {
  const envFailure = !android.envValid
    ? makeFailure('TOOL_VALIDATION_FAILED', 'android', 'Android environment prerequisites are incomplete.', {
      tool: 'adb',
      searchedLocations: ['ANDROID_SDK_ROOT', 'ANDROID_HOME', 'PATH'],
      selectedProvider: 'adb',
      rawVersion: android.adbVersion || null,
      remediation: ['Set ANDROID_SDK_ROOT or ANDROID_HOME, or ensure adb is on PATH.']
    })
    : null

  const adbFailure = !adbAvailable
    ? makeFailure(
      process.env.ADB_PATH && process.env.ADB_PATH.trim() ? 'TOOL_NOT_EXECUTABLE' : 'TOOL_NOT_FOUND',
      'android',
      'Android adb could not be resolved or executed.',
      {
        tool: 'adb',
        searchedLocations: adbDiscovery.searchedLocations,
        selectedProvider: null,
        rawVersion: android.adbVersion || null,
        remediation: [
          'Install Android platform-tools.',
          'Set ADB_PATH or ANDROID_SDK_ROOT/ANDROID_HOME if adb is installed in a non-standard location.'
        ]
      }
    )
    : null

  const avdHint = android.avds.configured.length > 0
    ? `Configured AVD(s) retained on disk (${android.avds.configured.join(', ')}); boot the intended AVD or connect a device, then re-run adb devices.`
    : 'Start an emulator or connect a device, then re-run adb devices.'
  const deviceFailure = adbAvailable && android.deviceDiscoverySucceeded && android.devices === 0
    ? makeFailure('DEVICE_NOT_FOUND', 'android', 'No Android devices or emulators are connected.', {
      tool: 'adb',
      searchedLocations: ['adb devices -l'],
      selectedProvider: 'adb',
      rawVersion: android.adbVersion || null,
      remediation: [avdHint]
    })
    : adbAvailable && !android.deviceDiscoverySucceeded
      ? makeFailure('DEVICE_DISCOVERY_FAILED', 'android', 'Android device discovery failed.', {
        tool: 'adb',
        searchedLocations: ['adb devices -l'],
        selectedProvider: 'adb',
        rawVersion: android.adbVersion || null,
        remediation: ['Retry adb devices -l to confirm connected devices and running emulators before restarting any AVD.']
      })
      : null

  const diagnosticFailures = [adbFailure, envFailure, deviceFailure].filter((value): value is DiagnosticFailure => value !== null)

  return { envFailure, adbFailure, deviceFailure, diagnosticFailures }
}

function androidCapabilities(adbAvailable: boolean, installAvailable: boolean, logAvailable: boolean, diagnosticFailures: DiagnosticFailure[], deviceFailure: DiagnosticFailure | null, adbFailure: DiagnosticFailure | null, envFailure: DiagnosticFailure | null): PlatformEntry['capabilities'] {
  const applicationCapability = {
    availability: installAvailable,
    selectedProvider: installAvailable ? 'adb' : null,
    blockingFailure: installAvailable ? null : deviceFailure ?? adbFailure ?? envFailure
  }
  return {
    device_discovery: {
      availability: adbAvailable,
      selectedProvider: adbAvailable ? 'adb' : null,
      blockingFailure: adbAvailable ? null : diagnosticFailures[0] ?? null
    },
    install_app: { ...applicationCapability },
    launch_app: { ...applicationCapability },
    ui_interaction: { ...applicationCapability },
    screenshot: { ...applicationCapability },
    log_capture: {
      availability: logAvailable,
      selectedProvider: logAvailable ? 'adb' : null,
      blockingFailure: logAvailable ? null : adbFailure ?? envFailure
    },
    debug: {
      probeRequired: 'get_debugger_capabilities',
      availability: false,
      selectedProvider: null,
      blockingFailure: deviceFailure ?? adbFailure ?? envFailure
    }
  }
}
