import { readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import { buildIOSLatencyFixture, iosLatencyAppId } from '../../../fixtures/ios-latency-journey-app/build.js'
import { getIdbCmd, getXcrunCmd } from '../../../../src/utils/ios/utils.js'
import { BenchmarkSession, UnsafeMeasurement } from '../latency/end-to-end-session.js'
import { command, treeHash } from '../latency/end-to-end-environment.js'
import { loadingOnly, readyAfterResponse, startFixtureServer } from './fixture-network.js'
import { saveReport, type FixtureAttempt } from './ui-tree-report.js'

const deviceId = process.env.IOS_LATENCY_DEVICE_ID
const output = process.env.IOS_LATENCY_REPORT_PREFIX
if (!deviceId || !output) throw new Error('Set IOS_LATENCY_DEVICE_ID and IOS_LATENCY_REPORT_PREFIX')
const smoke = process.argv.includes('--smoke')
const networkOnly = process.argv.includes('--network-only')
const serverPath = 'dist/server.js'
const simulator = (operation: string, ...args: string[]) => command(getXcrunCmd(), ['simctl', operation, deviceId, ...args])
const launch = () => command(getXcrunCmd(), ['simctl', 'launch', '--terminate-running-process', deviceId!, iosLatencyAppId])
const abort = new AbortController()
const stages = [
  ['saved-session', 'idle-detail'], ['activate', 'active-detail'], ['home', 'home-screen'],
  ['saved-session', 'active-detail'], ['deactivate', 'idle-detail'], ['stop', 'stopped']
]
const selector = (resource_id: string) => ({ resource_id })
const steps = [{ id: 'launch', type: 'start_app', appId: iosLatencyAppId }, ...stages.flatMap(([target, expected], index) => [
  { id: `tap-${index}`, type: 'tap', selector: selector(target), waitFor: { condition: 'clickable', timeoutMs: 10000, pollIntervalMs: 100 } },
  { id: `assert-${index}`, type: 'assert', assertion: { kind: 'element_visible', selector: selector(expected) }, timeoutMs: 10000, pollIntervalMs: 100 }
])]

async function network(session: BenchmarkSession, attempt: FixtureAttempt, delayMs: number, metadata: Record<string, unknown>) {
  const local = await startFixtureServer()
  const observe = (step: string, remainingMs: number) =>
    session.call('get_ui_tree', { platform: 'ios', _metricsStepId: step }, attempt.requests, Math.max(1, Math.ceil(remainingMs)))
  try {
    process.env.SIMCTL_CHILD_LATENCY_FIXTURE_URL = local.url
    try { launch() }
    finally { delete process.env.SIMCTL_CHILD_LATENCY_FIXTURE_URL }
    const started = performance.now()
    attempt.setup_ms = started - attempt.started
    const loadingDeadline = performance.now() + 10000
    let initial = await observe('network-loading', loadingDeadline - performance.now())
    while (!loadingOnly(initial) && performance.now() < loadingDeadline) {
      if (abort.signal.aborted) throw new UnsafeMeasurement('INTERRUPTED')
      initial = await observe('network-loading', loadingDeadline - performance.now())
    }
    if (!loadingOnly(initial)) throw new Error('LOADING_ONLY_ASSERTION_FAILED')
    const resolution = initial.resolution as { width?: number; height?: number } | undefined
    if (resolution && typeof resolution.width === 'number' && typeof resolution.height === 'number') {
      metadata.fixture_tree_resolution = { width: resolution.width, height: resolution.height }
    }
    const sent = await local.release(delayMs, abort.signal)
    attempt.response_sent_ns = String(sent)
    const deadline = performance.now() + 15000
    do {
      const requested = process.hrtime.bigint()
      const tree = await observe('network-post-response', deadline - performance.now())
      const sample = attempt.requests.at(-1)!
      if (requested > sent && readyAfterResponse(tree, local.value, sample.tree, sent)) {
        attempt.assertion_request_started_ns = String(requested)
        attempt.flow_ms = performance.now() - started
        return
      }
    } while (performance.now() < deadline)
    throw new Error('READY_VALUE_ASSERTION_FAILED')
  } finally {
    try { await local.close() } catch { throw new UnsafeMeasurement('HTTP_CLEANUP_FAILED') }
  }
}

function simulatorIdentity() {
  const simctl = (...args: string[]) => JSON.parse(command(getXcrunCmd(), ['simctl', ...args]))
  const booted = simctl('list', 'devices', 'booted', '--json').devices as Record<string, { udid: string; deviceTypeIdentifier?: string }[]>
  const runtime = Object.keys(booted).find(key => booted[key].some(device => device.udid === deviceId))
  if (!runtime) throw new Error('BOOTED_SIMULATOR_REQUIRED')
  const model = booted[runtime].find(device => device.udid === deviceId)?.deviceTypeIdentifier
  const runtimeInfo = (simctl('list', 'runtimes', '--json').runtimes as { identifier: string; buildversion: string }[]).find(entry => entry.identifier === runtime)
  const idb = getIdbCmd()
  const targets = command(idb, ['list-targets', '--json'])
  if (!targets.includes(deviceId!)) throw new Error('IDB_TARGET_UNAVAILABLE')
  const interpreter = readFileSync(idb, 'utf8').split('\n')[0].replace(/^#!/, '').trim().split(/\s+/)
  const idbVersion = command(interpreter[0], [...interpreter.slice(1), '-c', 'import importlib.metadata; print(importlib.metadata.version("fb-idb"))'])
  return { model, runtime, runtime_build: runtimeInfo?.buildversion, idb: idbVersion, idb_companion: command('idb_companion', ['--version']), xcode: command('xcodebuild', ['-version']) }
}

const provenance = () => ({ server: treeHash('dist'), source: treeHash('src'), runner: treeHash('test/device/automated'),
  fixture_source: treeHash('test/fixtures/ios-latency-journey-app') })

async function main() {
  const attempts: FixtureAttempt[] = []
  const session = new BenchmarkSession(deviceId!, true, serverPath)
  const interrupt = () => { abort.abort(); session.abort() }
  process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt)
  let fixture: ReturnType<typeof buildIOSLatencyFixture> | undefined
  let ownsFixture = false
  let fatal: string | undefined
  let phase = 'checkout'
  let baselineIdentity: ReturnType<typeof provenance> | undefined
  let fixtureHash: string | undefined
  let metadata: Record<string, unknown> = {}
  try {
    if (!smoke && command('git', ['status', '--porcelain'])) throw new Error('CLEAN_CHECKOUT_REQUIRED')
    baselineIdentity = provenance()
    phase = 'simulator_preflight'
    metadata = { ...simulatorIdentity(), commit: command('git', ['rev-parse', 'HEAD']), build: baselineIdentity,
      package_version: JSON.parse(readFileSync('package.json', 'utf8')).version,
      host: { platform: process.platform, arch: process.arch, release: os.release(), node: process.version },
      timeouts_ms: { simctl: 30000, request: 300000, action: 30000, verification: 3000, assertion: 10000, network_poll: 15000 } }
    const installedApps = simulator('listapps')
    if (installedApps.includes(iosLatencyAppId)) throw new Error('FIXTURE_ALREADY_INSTALLED')
    phase = 'fixture_build'
    fixture = buildIOSLatencyFixture()
    fixtureHash = treeHash(fixture.app)
    metadata.fixture_sha256 = fixtureHash
    phase = 'fixture_install'
    ownsFixture = true
    simulator('install', fixture.app)
    phase = 'server_start'
    await session.connect()
    phase = 'sampling'
    for (const delay of networkOnly ? [100, 1500] : [undefined, 100, 1500]) {
      for (let iteration = 0; iteration < (smoke ? 1 : 13); iteration++) {
        if (abort.signal.aborted) throw new UnsafeMeasurement('INTERRUPTED')
        const attempt: FixtureAttempt = { case: delay === undefined ? 'static' : `network_${delay}ms`, iteration,
          warmup: !smoke && iteration < 3, started: performance.now(), setup_ms: 0, requests: [], success: false }
        attempts.push(attempt)
        try {
          // The preceding network attempt leaves the fixture running. Relaunch resets all in-memory state.
          if (delay === undefined) {
            launch()
            attempt.setup_ms = performance.now() - attempt.started
            const data = await session.call('run_journey', { platform: 'ios', responseMode: 'compact',
              defaults: { verificationMode: 'light', actionTimeoutMs: 30000, verificationTimeoutMs: 3000 }, steps }, attempt.requests)
            if (data.success !== true) throw new Error('JOURNEY_ASSERTION_FAILED')
            attempt.flow_ms = attempt.requests[0].elapsed_ms
          } else await network(session, attempt, delay, metadata)
          attempt.success = true
        } catch (error) {
          attempt.failure = error instanceof Error && /^[A-Z_]{3,80}$/.test(error.message) ? error.message : 'ATTEMPT_FAILED'
          if (error instanceof UnsafeMeasurement) throw error
        } finally {
          console.log(`${attempt.case} ${iteration + 1}: ${attempt.success ? 'PASS' : attempt.failure}`)
          saveReport(output!, smoke, networkOnly, metadata, attempts, undefined, false)
        }
      }
    }
  } catch (error) {
    fatal = `${phase}: ${error instanceof Error && /^[A-Z_]{3,80}$/.test(error.message) ? error.message : 'FAILED'}`
    console.error(fatal)
    if (phase !== 'sampling') console.error(error)
  } finally {
    try { await session.close() } catch { fatal ??= 'SERVER_CLEANUP_FAILED' }
    if (ownsFixture) {
      try {
        if (simulator('listapps').includes(iosLatencyAppId)) simulator('uninstall', iosLatencyAppId)
      } catch { fatal ??= 'FIXTURE_CLEANUP_FAILED' }
    }
    try {
      if (baselineIdentity && JSON.stringify(baselineIdentity) !== JSON.stringify(provenance())) fatal ??= 'BENCHMARK_IDENTITY_CHANGED'
      if (fixture && fixtureHash !== treeHash(fixture.app)) fatal ??= 'FIXTURE_IDENTITY_CHANGED'
    } catch { fatal ??= 'IDENTITY_RECHECK_FAILED' }
    if (fixture) rmSync(fixture.directory, { recursive: true, force: true })
    process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt)
    saveReport(output!, smoke, networkOnly, metadata, attempts, fatal, true)
    if (fatal || attempts.some(attempt => !attempt.warmup && !attempt.success)) process.exitCode = 1
  }
}

await main()
