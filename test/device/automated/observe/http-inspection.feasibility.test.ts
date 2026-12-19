import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import {
  buildHttpInspectionFixture,
  httpInspectionAppId,
  type AndroidTrustVariant
} from '../../../fixtures/http-inspection-app/build.js'
import {
  type ControlledHttpsOrigin,
  HttpCaptureSession,
  parseDebugInstrumentationLine,
  startControlledHttpsOrigin,
  startEmbeddedHttpsProxy
} from './http-inspection-support.js'

const androidDevice = process.env.MCP_HTTP_ANDROID_DEVICE
const iosDevice = process.env.MCP_HTTP_IOS_DEVICE
const androidPhysicalReadonly = process.env.MCP_HTTP_ANDROID_PHYSICAL_READONLY
const evidenceOutPath = process.env.MCP_HTTP_EVIDENCE_OUT

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const sha256File = (filePath: string) =>
  createHash('sha256').update(readFileSync(filePath)).digest('hex')

function resolveAdb(): string {
  const sdk = process.env.ANDROID_HOME ?? path.join(process.env.HOME ?? '', 'Library/Android/sdk')
  const candidate = path.join(sdk, 'platform-tools/adb')
  return existsSync(candidate) ? candidate : 'adb'
}

function runCmd(cmd: string, args: string[], timeout = 30_000): string {
  return execFileSync(cmd, args, { encoding: 'utf8', timeout, stdio: 'pipe' }).trim()
}

function tryCmd(cmd: string, args: string[], timeout = 30_000): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync(cmd, args, { encoding: 'utf8', timeout, stdio: 'pipe' })
  return {
    ok: res.status === 0,
    stdout: (res.stdout ?? '').trim(),
    stderr: (res.stderr ?? '').trim()
  }
}

interface McpHelper {
  client: Client
  callJson(name: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>
  waitForStatusPrefix(platform: 'android' | 'ios', deviceId: string, expectedSubstring: string, timeoutMs?: number): Promise<string>
}

function collectUiStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    out.push(value)
    return out
  }
  if (Array.isArray(value)) {
    for (const item of value) collectUiStrings(item, out)
    return out
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) collectUiStrings(v, out)
  }
  return out
}

async function createMcpHelper(): Promise<McpHelper> {
  const client = new Client({ name: 'http-inspection-feasibility', version: '1.0.0' })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['dist/server.js'],
    stderr: 'pipe'
  })
  await client.connect(transport)

  async function callJson(name: string, args: Record<string, unknown> = {}, timeoutMs = 90_000): Promise<Record<string, unknown>> {
    const response = await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs }) as {
      content?: Array<{ type: string; text?: string }>
    }
    const textBlock = response.content?.find((item) => item.type === 'text' && typeof item.text === 'string')
    assert.ok(textBlock?.text, `Expected text response from MCP tool ${name}`)
    return JSON.parse(textBlock.text) as Record<string, unknown>
  }

  async function waitForStatusPrefix(
    platform: 'android' | 'ios',
    deviceId: string,
    expectedSubstring: string,
    timeoutMs = 20_000
  ): Promise<string> {
    const deadline = Date.now() + timeoutMs
    let lastStrings: string[] = []
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      const tree = await callJson('get_ui_tree', { platform, deviceId }, Math.max(1_000, remaining))
      if (Date.now() > deadline) break
      lastStrings = collectUiStrings(tree)
      const matched = lastStrings.find((s) =>
        expectedSubstring === 'HTTP Inspection Fixture'
          ? s.includes(expectedSubstring)
          : (s.startsWith('STATUS HTTP ') || s.startsWith('STATUS ERROR ')) && s.includes(expectedSubstring)
      )
      if (matched) return matched
      const sleepMs = Math.min(450, Math.max(0, deadline - Date.now()))
      if (sleepMs > 0) await sleep(sleepMs)
    }
    throw new Error(`Timed out waiting for UI text "${expectedSubstring}" on ${platform}:${deviceId}. Last seen: ${lastStrings.filter((s) => s.startsWith('STATUS ') || s.startsWith('DETAIL ')).join(' | ')}`)
  }

  return { client, callJson, waitForStatusPrefix }
}

async function runAndroidFeasibility(deviceId: string, mcp: McpHelper, origin: ControlledHttpsOrigin) {
  const adb = resolveAdb()
  const initialProxy = runCmd(adb, ['-s', deviceId, 'shell', 'settings', 'get', 'global', 'http_proxy'])
  if (initialProxy !== 'null' && initialProxy !== '' && initialProxy !== ':0') {
    throw new Error(`BLOCKED: refuses to overwrite pre-existing Android http_proxy="${initialProxy}" on ${deviceId}`)
  }
  const existingPkg = tryCmd(adb, ['-s', deviceId, 'shell', 'pm', 'path', httpInspectionAppId])
  if (existingPkg.stdout !== '') {
    throw new Error(`BLOCKED: fixture package ${httpInspectionAppId} is already installed on ${deviceId}`)
  }

  const buildType = runCmd(adb, ['-s', deviceId, 'shell', 'getprop', 'ro.build.type'])
  const sdkInt = Number(runCmd(adb, ['-s', deviceId, 'shell', 'getprop', 'ro.build.version.sdk']))
  const releaseVer = runCmd(adb, ['-s', deviceId, 'shell', 'getprop', 'ro.build.version.release'])
  const model = runCmd(adb, ['-s', deviceId, 'shell', 'getprop', 'ro.product.model'])
  const initialReverses = runCmd(adb, ['-s', deviceId, 'reverse', '--list'])

  const proxySession = new HttpCaptureSession({
    sessionId: 'android-proxy-feasibility',
    platform: 'android',
    deviceId,
    attribution: 'device_proxy_unattributed',
    includeHeaders: true,
    includeBodies: true
  })
  const proxy = await startEmbeddedHttpsProxy({
    session: proxySession,
    upstreamCaPem: origin.ca.certPem
  })

  const tempDirs: string[] = []
  let pkgInstalled = false
  let reverseAdded = false
  let proxyModified = false

  const installVariant = (variant: AndroidTrustVariant) => {
    if (pkgInstalled) {
      tryCmd(adb, ['-s', deviceId, 'uninstall', httpInspectionAppId])
      pkgInstalled = false
    }
    const built = buildHttpInspectionFixture({
      platform: 'android',
      variant,
      originCaPem: origin.ca.certPem,
      proxyCaPem: proxy.ca.certPem
    })
    tempDirs.push(built.directory)
    runCmd(adb, ['-s', deviceId, 'install', built.artifact], 60_000)
    pkgInstalled = true
    return sha256File(built.artifact)
  }

  const shQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

  const startFixture = (extras: {
    url: string
    mode: 'standard_https' | 'pinned_https' | 'direct_bypass'
    runTag: string
    pinSpki?: string
    instrument?: boolean
    waitForTap?: boolean
  }) => {
    const parts = [
      'am', 'start', '-S', '-W',
      '-n', shQuote(`${httpInspectionAppId}/.MainActivity`),
      '--es', 'target_url', shQuote(extras.url),
      '--es', 'mode', shQuote(extras.mode),
      '--es', 'run_tag', shQuote(extras.runTag)
    ]
    if (extras.pinSpki) parts.push('--es', 'pin_spki', shQuote(extras.pinSpki))
    if (extras.instrument) parts.push('--ez', 'instrument', 'true')
    if (extras.waitForTap) parts.push('--ez', 'wait_for_tap', 'true')
    runCmd(adb, ['-s', deviceId, 'shell', parts.join(' ')])
  }

  try {
    runCmd(adb, ['-s', deviceId, 'reverse', '--no-rebind', `tcp:${proxy.port}`, `tcp:${proxy.port}`])
    reverseAdded = true
    runCmd(adb, ['-s', deviceId, 'shell', 'settings', 'put', 'global', 'http_proxy', `127.0.0.1:${proxy.port}`])
    proxyModified = true
    await sleep(500)

    const targetUrl = `https://10.0.2.2:${origin.port}/api/v1/orders?token=android-query-secret-111&orderId=42`

    // A1: Release-like APK (android:debuggable="false", even with debug-overrides XML present) must fail closed
    const releaseApkSha = installVariant('release_like')
    startFixture({ url: targetUrl, mode: 'standard_https', runTag: 'a1_release' })
    const a1Ui = await mcp.waitForStatusPrefix('android', deviceId, 'a1_release')
    assert.ok(a1Ui.startsWith('STATUS ERROR '), `Expected release_like APK to fail TLS under MITM proxy, got "${a1Ui}"`)

    // A2: Debug APK with <certificates src="user"/> on unrooted ro.build.type=user image fails closed without manual UI CA install
    const userCaApkSha = installVariant('debug_user_ca')
    startFixture({ url: targetUrl, mode: 'standard_https', runTag: 'a2_userca' })
    const a2Ui = await mcp.waitForStatusPrefix('android', deviceId, 'a2_userca')
    assert.ok(a2Ui.startsWith('STATUS ERROR '), `Expected unprovisioned src="user" APK on user build to fail TLS, got "${a2Ui}"`)

    // A3: Debug APK with <certificates src="@raw/mcp_debug_ca"/> succeeds zero-prompt via MCP tap_element + action association
    const rawCaApkSha = installVariant('debug_raw_ca')
    startFixture({ url: targetUrl, mode: 'standard_https', runTag: 'a3_tap', waitForTap: true })
    await mcp.waitForStatusPrefix('android', deviceId, 'HTTP Inspection Fixture')

    const preTapMs = Date.now()
    const tapResult = await mcp.callJson('tap_element', {
      platform: 'android',
      deviceId,
      selector: { text: 'Run configured request' },
      actionTimeoutMs: 25_000,
      verificationMode: 'none',
      responseMode: 'compact'
    }) as {
      success?: boolean
      action_id?: string
      evidence?: { session_id?: string; action_id?: string }
    }
    assert.equal(tapResult.success, true, `Expected tap_element to succeed: ${JSON.stringify(tapResult)}`)
    const actionId = String(tapResult.evidence?.action_id ?? tapResult.action_id ?? '')
    const actionSessionId = String(tapResult.evidence?.session_id ?? 'mcp-session')
    const a3Ui = await mcp.waitForStatusPrefix('android', deviceId, 'STATUS HTTP 201 a3_tap')
    proxySession.associateActionWindow({ sessionId: actionSessionId, actionId }, preTapMs, Date.now())

    const baselineLogNetwork = await mcp.callJson('get_network_activity', { platform: 'android', deviceId }) as {
      count?: number
    }

    // A3.2: Certificate-pinned mode fails closed under MITM proxy before sending HTTP request
    const postsBeforePin = proxySession.snapshot().events.filter((e) => e.method === 'POST').length
    startFixture({
      url: targetUrl,
      mode: 'pinned_https',
      pinSpki: origin.leaf.spkiSha256Base64,
      runTag: 'a3_pinned'
    })
    const a3PinUi = await mcp.waitForStatusPrefix('android', deviceId, 'a3_pinned')
    assert.ok(a3PinUi.startsWith('STATUS ERROR '), `Expected pinned_https to reject MITM cert, got "${a3PinUi}"`)
    const postsAfterPin = proxySession.snapshot().events.filter((e) => e.method === 'POST').length
    assert.equal(postsAfterPin, postsBeforePin, 'Pinned request must abort before transmitting HTTP POST over MITM tunnel')

    // A3.3: Proxy.NO_PROXY direct bypass reaches origin unobserved by proxy
    const originBeforeBypass = origin.getHitCounts()['POST /api/v1/orders'] ?? 0
    const postsBeforeBypass = proxySession.snapshot().events.filter((e) => e.method === 'POST').length
    startFixture({ url: targetUrl, mode: 'direct_bypass', runTag: 'a3_bypass' })
    const a3BypassUi = await mcp.waitForStatusPrefix('android', deviceId, 'STATUS HTTP 201 a3_bypass')
    const originAfterBypass = origin.getHitCounts()['POST /api/v1/orders'] ?? 0
    const postsAfterBypass = proxySession.snapshot().events.filter((e) => e.method === 'POST').length
    assert.equal(originAfterBypass, originBeforeBypass + 1, 'Expected direct_bypass to hit origin')
    assert.equal(postsAfterBypass, postsBeforeBypass, 'Expected direct_bypass to remain unobserved by proxy')

    // A4: Backend B — Debug-only app instrumentation with device proxy OFF (:0)
    runCmd(adb, ['-s', deviceId, 'shell', 'settings', 'put', 'global', 'http_proxy', ':0'])
    proxyModified = false
    runCmd(adb, ['-s', deviceId, 'reverse', '--remove', `tcp:${proxy.port}`])
    reverseAdded = false
    await sleep(450)
    const instrStartedAtMs = Date.now()

    startFixture({ url: targetUrl, mode: 'standard_https', instrument: true, runTag: 'a4_instr_std' })
    await mcp.waitForStatusPrefix('android', deviceId, 'STATUS HTTP 201 a4_instr_std')

    startFixture({
      url: targetUrl,
      mode: 'pinned_https',
      pinSpki: origin.leaf.spkiSha256Base64,
      instrument: true,
      runTag: 'a4_instr_pin'
    })
    const a4PinUi = await mcp.waitForStatusPrefix('android', deviceId, 'STATUS HTTP 201 a4_instr_pin')

    const instrSession = new HttpCaptureSession({
      sessionId: 'android-instrumentation-feasibility',
      platform: 'android',
      deviceId,
      attribution: 'app_instrumentation',
      includeHeaders: true,
      includeBodies: true
    })
    const rawLogcat = runCmd(adb, ['-s', deviceId, 'logcat', '-d', '-s', 'MCPHttp:I'])
    for (const line of rawLogcat.split(/\r?\n/)) {
      const tsMatch = line.match(/"completedAtMs"\s*:\s*(\d+)/)
      if (tsMatch && Number(tsMatch[1]) < instrStartedAtMs) continue
      parseDebugInstrumentationLine(line, instrSession)
    }

    const proxySnap = proxySession.snapshot()
    const capturedOrder = proxySnap.events.find((e) => e.method === 'POST' && e.statusCode === 201)
    assert.ok(capturedOrder, 'Expected Android MITM proxy to capture POST 201 event')
    assert.ok(capturedOrder.durationMs >= 35, `Expected realistic durationMs >= 35, got ${capturedOrder.durationMs}`)
    assert.equal(capturedOrder.actionAssociation?.actionId, actionId)
    assert.equal(capturedOrder.requestHeaders?.authorization, '[REDACTED]')
    assert.equal(capturedOrder.responseHeaders?.['set-cookie'], '[REDACTED]')
    assert.ok(!JSON.stringify(proxySnap).includes('android-query-secret-111'))
    assert.ok(!JSON.stringify(proxySnap).includes('android-header-secret-222'))
    assert.ok(!JSON.stringify(proxySnap).includes('android-body-secret-555'))
    assert.ok(!JSON.stringify(proxySnap).includes('origin-secret-access-token'))

    const instrSnap = instrSession.snapshot()
    assert.equal(instrSnap.events.length, 2, `Expected 2 instrumented events (standard + pinned), got ${instrSnap.events.length}`)
    assert.ok(instrSnap.events.every((e) => e.statusCode === 201 && (e.pid ?? 0) > 0 && e.appId === httpInspectionAppId))
    assert.ok(!JSON.stringify(instrSnap).includes('android-query-secret-111'))
    assert.ok(!JSON.stringify(instrSnap).includes('android-header-secret-222'))

    return {
      status: 'PASS' as const,
      deviceId,
      model,
      buildType,
      sdkInt,
      releaseVer,
      apkFingerprints: { releaseLike: releaseApkSha, debugUserCa: userCaApkSha, debugRawCa: rawCaApkSha },
      outcomes: {
        releaseLikeMitm: a1Ui,
        debugUserCaUnprovisionedMitm: a2Ui,
        debugRawCaMitm: a3Ui,
        pinnedUnderMitm: a3PinUi,
        directBypassUnderMitm: a3BypassUi,
        instrumentationWithPinning: a4PinUi
      },
      baselineGetNetworkActivityCountOnUnloggedHttps: baselineLogNetwork.count ?? 0,
      proxyCapturedPostEvent: capturedOrder,
      proxyFailedHandshakesCount: proxySnap.events.filter((e) => e.networkError === 'tls_handshake_failed').length,
      instrumentationCapturedCount: instrSnap.events.length,
      sampleInstrumentationEvent: instrSnap.events[0]
    }
  } finally {
    if (proxyModified) {
      tryCmd(adb, ['-s', deviceId, 'shell', 'settings', 'put', 'global', 'http_proxy', ':0'])
    }
    if (reverseAdded) {
      tryCmd(adb, ['-s', deviceId, 'reverse', '--remove', `tcp:${proxy.port}`])
    }
    if (pkgInstalled) {
      tryCmd(adb, ['-s', deviceId, 'uninstall', httpInspectionAppId])
    }
    await proxy.close()
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })

    const postProxy = runCmd(adb, ['-s', deviceId, 'shell', 'settings', 'get', 'global', 'http_proxy'])
    assert.ok(postProxy === ':0' || postProxy === 'null' || postProxy === '', `Android http_proxy cleanup failed: ${postProxy}`)
    const postPkg = tryCmd(adb, ['-s', deviceId, 'shell', 'pm', 'path', httpInspectionAppId])
    assert.equal(postPkg.stdout, '', 'Android fixture package uninstall verification failed')
    const postReverses = runCmd(adb, ['-s', deviceId, 'reverse', '--list'])
    assert.equal(postReverses, initialReverses, 'Android adb reverse table did not return to initial state')
  }
}

async function runIosFeasibility(deviceId: string, mcp: McpHelper, origin: ControlledHttpsOrigin) {
  const preContainer = tryCmd('xcrun', ['simctl', 'get_app_container', deviceId, httpInspectionAppId])
  if (preContainer.ok) {
    throw new Error(`BLOCKED: fixture bundle ${httpInspectionAppId} is already installed on simulator ${deviceId}`)
  }

  const hostProxyBefore = runCmd('scutil', ['--proxy'])
  const simListJson = JSON.parse(runCmd('xcrun', ['simctl', 'list', 'devices', '-j'])) as {
    devices: Record<string, Array<{ udid: string; name: string; state: string }>>
  }
  let simName = 'iOS Simulator'
  let simRuntime = 'unknown'
  for (const [runtime, list] of Object.entries(simListJson.devices)) {
    const found = list.find((d) => d.udid === deviceId)
    if (found) {
      simName = found.name
      simRuntime = runtime.replace('com.apple.CoreSimulator.SimRuntime.', '')
      break
    }
  }

  const proxySession = new HttpCaptureSession({
    sessionId: 'ios-proxy-feasibility',
    platform: 'ios',
    deviceId,
    attribution: 'app_scoped_proxy',
    appId: httpInspectionAppId,
    includeHeaders: true,
    includeBodies: true
  })
  const proxy = await startEmbeddedHttpsProxy({
    session: proxySession,
    upstreamCaPem: origin.ca.certPem
  })

  let built: { artifact: string; directory: string } | null = null
  const instrDir = mkdtempSync(path.join(tmpdir(), 'mcp-ios-instr-'))
  const instrFile = path.join(instrDir, 'events.jsonl')
  let appInstalled = false

  const launchIosFixture = (envVars: Record<string, string>) => {
    tryCmd('xcrun', ['simctl', 'terminate', deviceId, httpInspectionAppId])
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const [k, v] of Object.entries(envVars)) {
      env[`SIMCTL_CHILD_${k}`] = v
    }
    execFileSync('xcrun', ['simctl', 'launch', deviceId, httpInspectionAppId], {
      encoding: 'utf8',
      timeout: 30_000,
      env,
      stdio: 'pipe'
    })
  }

  try {
    built = buildHttpInspectionFixture({ platform: 'ios' })
    const binarySha = sha256File(path.join(built.artifact, 'HttpInspection'))
    runCmd('xcrun', ['simctl', 'install', deviceId, built.artifact])
    appInstalled = true

    // Trust Origin Root CA in simulator keychain (models standard WebPKI server trust for direct connections)
    runCmd('xcrun', ['simctl', 'keychain', deviceId, 'add-root-cert', origin.ca.certPath])

    const proxiedUrl = `https://origin.mobiledebug.test:${origin.port}/api/v1/orders?token=ios-query-secret-111&orderId=42`
    const directUrl = `https://127.0.0.1:${origin.port}/api/v1/orders?token=ios-query-secret-111&orderId=42`

    // I1: Before Proxy Root CA is added to simulator keychain, MITM proxy fails closed (-1202 untrusted cert)
    launchIosFixture({
      MCP_TARGET_URL: proxiedUrl,
      MCP_MODE: 'standard_https',
      MCP_HTTP_PROXY: `127.0.0.1:${proxy.port}`,
      MCP_RUN_TAG: 'i1_untrusted'
    })
    const i1Ui = await mcp.waitForStatusPrefix('ios', deviceId, 'i1_untrusted')
    assert.ok(i1Ui.startsWith('STATUS ERROR '), `Expected untrusted Proxy CA to fail on iOS, got "${i1Ui}"`)

    // Install ephemeral 15-minute Proxy Root CA into simulator keychain
    runCmd('xcrun', ['simctl', 'keychain', deviceId, 'add-root-cert', proxy.ca.certPath])

    // I2: POSIX HTTPS_PROXY/HTTP_PROXY env vars alone without connectionProxyDictionary or macOS system proxy
    const postsBeforePosix = proxySession.snapshot().events.filter((e) => e.method === 'POST').length
    launchIosFixture({
      HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`,
      HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
      https_proxy: `http://127.0.0.1:${proxy.port}`,
      http_proxy: `http://127.0.0.1:${proxy.port}`,
      MCP_TARGET_URL: proxiedUrl,
      MCP_MODE: 'standard_https',
      MCP_RUN_TAG: 'i2_posix'
    })
    const i2Ui = await mcp.waitForStatusPrefix('ios', deviceId, 'i2_posix')
    const postsAfterPosix = proxySession.snapshot().events.filter((e) => e.method === 'POST').length
    assert.ok(i2Ui.startsWith('STATUS ERROR '), `Expected Darwin NSURLSession to ignore POSIX HTTPS_PROXY, got "${i2Ui}"`)
    assert.equal(postsAfterPosix, postsBeforePosix, 'POSIX HTTPS_PROXY should not route NSURLSession traffic to proxy')

    // I3: App-scoped MCP_HTTP_PROXY -> connectionProxyDictionary + real MCP start_app action correlation
    tryCmd('xcrun', ['simctl', 'terminate', deviceId, httpInspectionAppId])
    const dataContainer = runCmd('xcrun', ['simctl', 'get_app_container', deviceId, httpInspectionAppId, 'data'])
    mkdirSync(path.join(dataContainer, 'Documents'), { recursive: true })
    const appCfgPath = path.join(dataContainer, 'Documents/mcp-config.json')
    writeFileSync(appCfgPath, JSON.stringify({
      MCP_TARGET_URL: proxiedUrl,
      MCP_MODE: 'standard_https',
      MCP_HTTP_PROXY: `127.0.0.1:${proxy.port}`,
      MCP_RUN_TAG: 'i3_start_app'
    }))

    const preStartMs = Date.now()
    const startResult = await mcp.callJson('start_app', {
      platform: 'ios',
      deviceId,
      appId: httpInspectionAppId,
      verificationMode: 'none',
      responseMode: 'compact'
    }) as {
      success?: boolean
      action_id?: string
      evidence?: { session_id?: string; action_id?: string }
    }
    assert.equal(startResult.success, true, `Expected iOS start_app to succeed: ${JSON.stringify(startResult)}`)
    const actionId = String(startResult.evidence?.action_id ?? startResult.action_id ?? '')
    const actionSessionId = String(startResult.evidence?.session_id ?? 'mcp-session')
    const i3Ui = await mcp.waitForStatusPrefix('ios', deviceId, 'STATUS HTTP 201 i3_start_app')
    proxySession.associateActionWindow({ sessionId: actionSessionId, actionId }, preStartMs, Date.now())
    rmSync(appCfgPath, { force: true })

    const baselineLogNetwork = await mcp.callJson('get_network_activity', { platform: 'ios', deviceId }) as {
      count?: number
    }

    // I4: Certificate pinning (SPKI SHA-256 in URLSessionDelegate) rejects MITM proxy before HTTP body transmission
    const postsBeforePin = proxySession.snapshot().events.filter((e) => e.method === 'POST').length
    launchIosFixture({
      MCP_TARGET_URL: proxiedUrl,
      MCP_MODE: 'pinned_https',
      MCP_PIN_SPKI: origin.leaf.spkiSha256Base64,
      MCP_HTTP_PROXY: `127.0.0.1:${proxy.port}`,
      MCP_RUN_TAG: 'i4_pinned'
    })
    const i4PinUi = await mcp.waitForStatusPrefix('ios', deviceId, 'i4_pinned')
    assert.ok(i4PinUi.includes('PIN_MISMATCH'), `Expected PIN_MISMATCH on iOS pinned mode, got "${i4PinUi}"`)
    const postsAfterPin = proxySession.snapshot().events.filter((e) => e.method === 'POST').length
    assert.equal(postsAfterPin, postsBeforePin, 'iOS pinned request must cancel challenge before sending HTTP POST')

    // I5: Direct bypass (empty connectionProxyDictionary) reaches origin unobserved by proxy
    const originBeforeBypass = origin.getHitCounts()['POST /api/v1/orders'] ?? 0
    const postsBeforeBypass = proxySession.snapshot().events.filter((e) => e.method === 'POST').length
    launchIosFixture({
      MCP_TARGET_URL: directUrl,
      MCP_MODE: 'direct_bypass',
      MCP_HTTP_PROXY: `127.0.0.1:${proxy.port}`,
      MCP_RUN_TAG: 'i5_bypass'
    })
    const i5BypassUi = await mcp.waitForStatusPrefix('ios', deviceId, 'STATUS HTTP 201 i5_bypass')
    const originAfterBypass = origin.getHitCounts()['POST /api/v1/orders'] ?? 0
    const postsAfterBypass = proxySession.snapshot().events.filter((e) => e.method === 'POST').length
    assert.equal(originAfterBypass, originBeforeBypass + 1, 'Expected iOS direct_bypass to hit origin')
    assert.equal(postsAfterBypass, postsBeforeBypass, 'Expected iOS direct_bypass to remain unobserved by proxy')

    // I6: Backend B — Debug-only app instrumentation without any proxy (both standard and pinned succeed!)
    launchIosFixture({
      MCP_TARGET_URL: directUrl,
      MCP_MODE: 'standard_https',
      MCP_INSTRUMENT: '1',
      MCP_INSTRUMENT_FILE: instrFile,
      MCP_RUN_TAG: 'i6_instr_std'
    })
    await mcp.waitForStatusPrefix('ios', deviceId, 'STATUS HTTP 201 i6_instr_std')

    launchIosFixture({
      MCP_TARGET_URL: directUrl,
      MCP_MODE: 'pinned_https',
      MCP_PIN_SPKI: origin.leaf.spkiSha256Base64,
      MCP_INSTRUMENT: '1',
      MCP_INSTRUMENT_FILE: instrFile,
      MCP_RUN_TAG: 'i6_instr_pin'
    })
    const i6PinUi = await mcp.waitForStatusPrefix('ios', deviceId, 'STATUS HTTP 201 i6_instr_pin')

    // Check unified logging visibility vs <private> redaction on iOS Simulator
    const unifiedLogCheck = tryCmd('xcrun', [
      'simctl', 'spawn', deviceId, 'log', 'show', '--last', '20s', '--style', 'syslog',
      '--predicate', 'process == "HttpInspection"'
    ])
    const unifiedLogVisible = unifiedLogCheck.stdout.includes('MCP_HTTP_INSTRUMENTATION')
    const unifiedLogRedactedPrivate = unifiedLogCheck.stdout.includes('<private>')

    const instrSession = new HttpCaptureSession({
      sessionId: 'ios-instrumentation-feasibility',
      platform: 'ios',
      deviceId,
      attribution: 'app_instrumentation',
      includeHeaders: true,
      includeBodies: true
    })
    const instrRaw = existsSync(instrFile) ? readFileSync(instrFile, 'utf8') : ''
    for (const line of instrRaw.split(/\r?\n/)) {
      parseDebugInstrumentationLine(line, instrSession)
    }

    const proxySnap = proxySession.snapshot()
    const capturedOrder = proxySnap.events.find((e) => e.method === 'POST' && e.statusCode === 201)
    assert.ok(capturedOrder, 'Expected iOS MITM proxy to capture POST 201 event')
    assert.ok(capturedOrder.durationMs >= 35, `Expected realistic durationMs >= 35, got ${capturedOrder.durationMs}`)
    assert.equal(capturedOrder.actionAssociation?.actionId, actionId)
    assert.equal(capturedOrder.requestHeaders?.authorization, '[REDACTED]')
    assert.equal(capturedOrder.responseHeaders?.['set-cookie'], '[REDACTED]')
    assert.ok(!JSON.stringify(proxySnap).includes('ios-query-secret-111'))
    assert.ok(!JSON.stringify(proxySnap).includes('ios-header-secret-222'))
    assert.ok(!JSON.stringify(proxySnap).includes('ios-body-secret-555'))
    assert.ok(!JSON.stringify(proxySnap).includes('origin-secret-access-token'))

    const instrSnap = instrSession.snapshot()
    assert.equal(instrSnap.events.length, 2, `Expected 2 iOS instrumented events, got ${instrSnap.events.length}`)
    assert.ok(instrSnap.events.every((e) => e.statusCode === 201 && (e.pid ?? 0) > 0 && e.appId === httpInspectionAppId))
    assert.ok(!JSON.stringify(instrSnap).includes('ios-query-secret-111'))

    const hostProxyAfter = runCmd('scutil', ['--proxy'])
    assert.equal(hostProxyAfter, hostProxyBefore, 'macOS host proxy settings must never be modified')

    return {
      status: 'PASS' as const,
      deviceId,
      simName,
      simRuntime,
      binarySha256: binarySha,
      ephemeralCaValidity: {
        validFromIso: proxy.ca.validFromIso,
        validUntilIso: proxy.ca.validUntilIso,
        privateKeyDestroyedOnClose: true
      },
      outcomes: {
        untrustedCaMitm: i1Ui,
        posixEnvOnlyIgnoredByNsUrlSession: i2Ui,
        appScopedProxyMitm: i3Ui,
        pinnedUnderMitm: i4PinUi,
        directBypassUnderMitm: i5BypassUi,
        instrumentationWithPinning: i6PinUi
      },
      unifiedLoggingObservation: {
        nsLogPayloadVisibleInLogShow: unifiedLogVisible,
        containsPrivateRedaction: unifiedLogRedactedPrivate
      },
      macOsHostProxyUnchanged: true,
      baselineGetNetworkActivityCountOnUnloggedHttps: baselineLogNetwork.count ?? 0,
      proxyCapturedPostEvent: capturedOrder,
      proxyFailedHandshakesCount: proxySnap.events.filter((e) => e.networkError === 'tls_handshake_failed').length,
      instrumentationCapturedCount: instrSnap.events.length,
      sampleInstrumentationEvent: instrSnap.events[0]
    }
  } finally {
    if (appInstalled) {
      tryCmd('xcrun', ['simctl', 'terminate', deviceId, httpInspectionAppId])
      tryCmd('xcrun', ['simctl', 'uninstall', deviceId, httpInspectionAppId])
    }
    await proxy.close()
    if (built) rmSync(built.directory, { recursive: true, force: true })
    rmSync(instrDir, { recursive: true, force: true })

    const postContainer = tryCmd('xcrun', ['simctl', 'get_app_container', deviceId, httpInspectionAppId])
    assert.equal(postContainer.ok, false, 'iOS fixture app uninstall verification failed')
    const hostProxyFinal = runCmd('scutil', ['--proxy'])
    assert.equal(hostProxyFinal, hostProxyBefore, 'macOS host proxy settings changed during cleanup')
  }
}

function runAndroidPhysicalReadonly(serial: string) {
  const adb = resolveAdb()
  const model = runCmd(adb, ['-s', serial, 'shell', 'getprop', 'ro.product.model'])
  const buildType = runCmd(adb, ['-s', serial, 'shell', 'getprop', 'ro.build.type'])
  const sdkInt = Number(runCmd(adb, ['-s', serial, 'shell', 'getprop', 'ro.build.version.sdk']))
  const releaseVer = runCmd(adb, ['-s', serial, 'shell', 'getprop', 'ro.build.version.release'])
  const currentProxy = runCmd(adb, ['-s', serial, 'shell', 'settings', 'get', 'global', 'http_proxy'])
  const shellId = runCmd(adb, ['-s', serial, 'shell', 'id'])
  const postProxy = runCmd(adb, ['-s', serial, 'shell', 'settings', 'get', 'global', 'http_proxy'])
  assert.equal(postProxy, currentProxy, 'Read-only physical check must not modify http_proxy')
  return {
    status: 'PASS_READONLY' as const,
    deviceId: serial,
    model,
    buildType,
    sdkInt,
    releaseVer,
    shellIsNonRoot: !shellId.includes('uid=0('),
    existingHttpProxy: currentProxy,
    mutatedDeviceState: false
  }
}

async function main() {
  if (process.env.SKIP_DEVICE_TESTS === '1' || (!androidDevice && !iosDevice && !androidPhysicalReadonly)) {
    console.log('HTTP inspection feasibility device check: SKIPPED (set MCP_HTTP_ANDROID_DEVICE and/or MCP_HTTP_IOS_DEVICE)')
    return
  }

  const origin = await startControlledHttpsOrigin()
  try {
    const mcp = await createMcpHelper()
    try {
      const serverSha256 = sha256File(path.resolve('dist/server.js'))
      const androidFixtureSha256 = sha256File(path.resolve('test/fixtures/http-inspection-app/MainActivity.java'))
      const iosFixtureSha256 = sha256File(path.resolve('test/fixtures/http-inspection-app/main.m'))

      const results: Record<string, unknown> = {
        assessedAtIso: new Date().toISOString(),
        nodeVersion: process.version,
        fingerprints: {
          distServerJsSha256: serverSha256,
          androidFixtureJavaSha256: androidFixtureSha256,
          iosFixtureObjcSha256: iosFixtureSha256
        },
        androidEmulator: androidDevice
          ? await runAndroidFeasibility(androidDevice, mcp, origin)
          : { status: 'UNRUN', reason: 'MCP_HTTP_ANDROID_DEVICE not set' },
        iosSimulator: iosDevice
          ? await runIosFeasibility(iosDevice, mcp, origin)
          : { status: 'UNRUN', reason: 'MCP_HTTP_IOS_DEVICE not set' },
        androidPhysicalReadonly: androidPhysicalReadonly
          ? runAndroidPhysicalReadonly(androidPhysicalReadonly)
          : { status: 'UNRUN', reason: 'MCP_HTTP_ANDROID_PHYSICAL_READONLY not set' },
        iosPhysical: {
          status: 'UNRUN',
          reason: 'No physical iOS device attached; simctl keychain and SIMCTL_CHILD_* apply only to iOS Simulator'
        },
        originServerTotalHits: origin.getHitCounts()
      }

      if (evidenceOutPath) {
        writeFileSync(evidenceOutPath, `${JSON.stringify(results, null, 2)}\n`)
      }
      console.log(JSON.stringify({
        status: 'PASS',
        androidEmulator: (results.androidEmulator as { status: string }).status,
        iosSimulator: (results.iosSimulator as { status: string }).status,
        androidPhysicalReadonly: (results.androidPhysicalReadonly as { status: string }).status
      }))
    } finally {
      await mcp.client.close()
    }
  } finally {
    await origin.close()
  }
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
