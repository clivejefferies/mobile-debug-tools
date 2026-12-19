import assert from 'node:assert/strict'
import { X509Certificate } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
import { validateStartHttpTraceInput } from '../../../src/contracts/http-trace.js'
import {
  buildSetupGuidance,
  createEphemeralCa,
  createOrLoadPersistentCa,
  HttpTraceManager,
  HttpTraceSession,
  startEmbeddedHttpProxy,
  type HttpTraceManagerDeps
} from '../../../src/observe/network/http-trace/index.js'
import { createCompatibleDuplexPair } from '../../../src/observe/network/http-trace/proxy.js'
import { handleToolCall } from '../../../src/server/handlers/tool-handlers.js'

function testCaModeValidation(): void {
  const androidDefault = validateStartHttpTraceInput({ platform: 'android' })
  assert.equal(androidDefault.caMode, 'persistent')
  assert.equal(androidDefault.rotateCa, false)

  const iosDefault = validateStartHttpTraceInput({ platform: 'ios' })
  assert.equal(iosDefault.caMode, 'ephemeral')
  assert.equal(iosDefault.rotateCa, false)

  const androidEphemeral = validateStartHttpTraceInput({ platform: 'android', caMode: 'ephemeral' })
  assert.equal(androidEphemeral.caMode, 'ephemeral')

  const androidRotate = validateStartHttpTraceInput({ platform: 'android', rotateCa: true })
  assert.equal(androidRotate.caMode, 'persistent')
  assert.equal(androidRotate.rotateCa, true)

  assert.throws(() => validateStartHttpTraceInput({ platform: 'android', caMode: 'custom' }), /INVALID_ARGUMENT/)
  assert.throws(() => validateStartHttpTraceInput({ platform: 'android', caMode: 'ephemeral', rotateCa: true }), /INVALID_ARGUMENT/)
  assert.throws(() => validateStartHttpTraceInput({ platform: 'ios', rotateCa: true }), /INVALID_ARGUMENT/)
  assert.throws(
    () => validateStartHttpTraceInput({ platform: 'android', mode: 'instrumentation', appId: 'com.example.app', rotateCa: true }),
    /INVALID_ARGUMENT/
  )
}

function testPersistentCaLifecycleAndRecovery(): void {
  const caDir = mkdtempSync(path.join(tmpdir(), 'mcp-persistent-ca-test-'))
  try {
    // First creation: reused=false, files created with strict permissions
    const first = createOrLoadPersistentCa({ caDir })
    assert.equal(first.mode, 'persistent')
    assert.equal(first.reused, false)
    assert.equal(first.certPath, path.join(caDir, 'ca.cert.pem'))
    assert.ok(existsSync(first.certPath))
    assert.ok(existsSync(path.join(caDir, 'ca.key.pem')))
    if (process.platform !== 'win32') {
      assert.equal(statSync(path.join(caDir, 'ca.key.pem')).mode & 0o777, 0o600)
    }

    // Issued leaf cert is strictly <= 15 minutes even though root CA is 90 days
    const leaf = first.issueLeafCert(['api.example.test'])
    const leafX509 = new X509Certificate(leaf.certPem)
    const leafLifetimeMs = new Date(leafX509.validTo).getTime() - new Date(leafX509.validFrom).getTime()
    assert.ok(leafLifetimeMs <= 15 * 60 * 1000, `Expected <= 15m leaf cert, got ${leafLifetimeMs}ms`)
    assert.equal(leafX509.verify(new X509Certificate(first.certPem).publicKey), true)

    // Concurrent rotation on another handle does not break active handle's signing identity
    const rotatedWhileActive = createOrLoadPersistentCa({ caDir, rotate: true })
    assert.notEqual(rotatedWhileActive.spkiSha256Base64, first.spkiSha256Base64)
    const leafAfterConcurrentRotate = first.issueLeafCert(['uncached-after-rotate.test'])
    assert.equal(
      new X509Certificate(leafAfterConcurrentRotate.certPem).verify(new X509Certificate(first.certPem).publicKey),
      true
    )
    rotatedWhileActive.destroy()

    const firstLeafDir = first.leafWorkDir
    assert.ok(existsSync(firstLeafDir))
    first.destroy()
    assert.equal(first.isDestroyed(), false)
    assert.equal(first.isSessionCleanedUp(), true)
    assert.equal(existsSync(firstLeafDir), false)
    assert.equal(existsSync(first.certPath), true)
    assert.throws(() => first.issueLeafCert(['after-stop.test']), /CA_DESTROYED/)

    // Second load: reuses the latest persistent cert/SPKI (from rotatedWhileActive)
    const second = createOrLoadPersistentCa({ caDir })
    assert.equal(second.mode, 'persistent')
    assert.equal(second.reused, true)
    assert.equal(second.certPath, first.certPath)
    assert.equal(second.spkiSha256Base64, rotatedWhileActive.spkiSha256Base64)
    second.destroy()

    // Rotation: mints fresh CA with new SPKI
    const rotated = createOrLoadPersistentCa({ caDir, rotate: true })
    assert.equal(rotated.reused, false)
    assert.notEqual(rotated.spkiSha256Base64, second.spkiSha256Base64)
    rotated.destroy()

    // Corrupted cert file: auto-recovers instead of throwing
    writeFileSync(path.join(caDir, 'ca.cert.pem'), 'NOT A PEM CERT')
    const recovered = createOrLoadPersistentCa({ caDir })
    assert.equal(recovered.reused, false)
    assert.notEqual(recovered.spkiSha256Base64, rotated.spkiSha256Base64)
    recovered.destroy()
  } finally {
    rmSync(caDir, { recursive: true, force: true })
  }
}

async function testExpiredLeafCacheRefresh(): Promise<void> {
  const caDir = mkdtempSync(path.join(tmpdir(), 'mcp-leaf-refresh-test-'))
  try {
    // 0.05 min = 3s total lifetime (1s backdated, 2s forward, 0.75s refresh margin)
    const ca = createOrLoadPersistentCa({ caDir, leafValidityMinutes: 0.05 })
    const leaf1 = ca.issueLeafCert(['refresh.example.test'])
    const leaf1Cached = ca.issueLeafCert(['refresh.example.test'])
    assert.equal(leaf1Cached.certSha256Hex, leaf1.certSha256Hex)
    await new Promise((r) => setTimeout(r, 1_500))
    const leaf2 = ca.issueLeafCert(['refresh.example.test'])
    assert.notEqual(leaf2.certSha256Hex, leaf1.certSha256Hex)
    ca.destroy()
  } finally {
    rmSync(caDir, { recursive: true, force: true })
  }
}

async function testManagerPersistentReuseAndGuidance(): Promise<void> {
  const caDir = mkdtempSync(path.join(tmpdir(), 'mcp-mgr-ca-test-'))
  try {
    let proxyVal = 'null'
    let failReverseRemoveOnce = false
    const deps: HttpTraceManagerDeps = {
      async resolveDevice(platform, deviceId) {
        return { id: deviceId ?? (platform === 'android' ? 'emulator-5554' : 'sim-1'), platform, simulator: platform === 'ios' }
      },
      getAdbExecutable: () => 'adb',
      getXcrunExecutable: () => 'xcrun',
      execAdb(args) {
        if (args[0] === 'reverse' && args[1] === '--remove' && failReverseRemoveOnce) {
          failReverseRemoveOnce = false
          throw new Error('adb disconnected during reverse remove')
        }
        if (args[1] === 'settings' && args[2] === 'get') return proxyVal
        if (args[1] === 'settings' && args[2] === 'put') proxyVal = args[5] ?? 'null'
        return ''
      },
      execSimctl: () => '',
      hasOpenssl: () => true,
      spawnStream() { throw new Error('unused') },
      startProxy(session, options) {
        return startEmbeddedHttpProxy({
          session,
          caMode: options?.caMode,
          rotateCa: options?.rotateCa,
          caDir,
          listenTcp: false
        })
      }
    }
    const mgr = new HttpTraceManager(deps)

    // Session 1 on Android defaults to persistent CA
    const s1 = await mgr.start(validateStartHttpTraceInput({ platform: 'android', sessionId: 'and-1' }))
    assert.equal(s1.success, true)
    assert.equal(s1.ca?.mode, 'persistent')
    assert.equal(s1.ca?.reused, false)
    assert.equal(s1.ca?.key_destroyed_on_stop, false)
    assert.ok(s1.setup_guidance.required_steps.some((step) => step.includes('restart_app')))

    const stop1 = await mgr.stop('and-1')
    assert.equal(stop1.success, true)
    assert.equal(stop1.cleanup?.ca_destroyed, false)
    assert.deepEqual(stop1.cleanup?.warnings, [])

    // Session 2 reuses the same persistent CA
    const s2 = await mgr.start(validateStartHttpTraceInput({ platform: 'android', sessionId: 'and-2' }))
    assert.equal(s2.success, true)
    assert.equal(s2.ca?.mode, 'persistent')
    assert.equal(s2.ca?.reused, true)
    assert.equal(s2.ca?.cert_path, s1.ca?.cert_path)
    assert.equal(s2.ca?.spki_sha256_base64, s1.ca?.spki_sha256_base64)
    const stop2 = await mgr.stop('and-2')
    assert.equal(stop2.success, true)
    assert.equal(stop2.cleanup?.ca_destroyed, false)
    assert.deepEqual(stop2.cleanup?.warnings, [])

    // Session 3 rotates the persistent CA and preserves ca_destroyed=false across cleanup retry
    const s3 = await mgr.start(validateStartHttpTraceInput({ platform: 'android', sessionId: 'and-3', rotateCa: true }))
    assert.equal(s3.success, true)
    assert.equal(s3.ca?.reused, false)
    assert.notEqual(s3.ca?.spki_sha256_base64, s1.ca?.spki_sha256_base64)
    failReverseRemoveOnce = true
    const stop3First = await mgr.stop('and-3')
    assert.equal(stop3First.success, false)
    assert.equal(stop3First.cleanup?.ca_destroyed, false)
    assert.ok((stop3First.cleanup?.warnings.length ?? 0) > 0)
    const stop3Retry = await mgr.stop('and-3')
    assert.equal(stop3Retry.success, true)
    assert.equal(stop3Retry.cleanup?.ca_destroyed, false)
    assert.deepEqual(stop3Retry.cleanup?.warnings, [])

    // iOS defaults to ephemeral CA and shreds it on stop
    const iosStart = await mgr.start(validateStartHttpTraceInput({ platform: 'ios', sessionId: 'ios-1' }))
    assert.equal(iosStart.success, true)
    assert.equal(iosStart.ca?.mode, 'ephemeral')
    assert.equal(iosStart.ca?.reused, false)
    assert.equal(iosStart.ca?.key_destroyed_on_stop, true)
    const iosStop = await mgr.stop('ios-1')
    assert.equal(iosStop.success, true)
    assert.equal(iosStop.cleanup?.ca_destroyed, true)
    assert.deepEqual(iosStop.cleanup?.warnings, [])

    // MCP handler rejects rotateCa: true on ephemeral iOS with structured INVALID_ARGUMENT
    const badRotate = await handleToolCall('start_http_trace', { platform: 'ios', rotateCa: true })
    const badRotateJson = JSON.parse(badRotate.content[0].text!) as { success: boolean; failure_code: string }
    assert.equal(badRotateJson.success, false)
    assert.equal(badRotateJson.failure_code, 'INVALID_ARGUMENT')

    // Ephemeral Android guidance also instructs restarting already-running apps
    const ephGuidance = buildSetupGuidance('android', 'proxy', '/tmp/ca.pem', 8888, 'ephemeral')
    assert.ok(ephGuidance.required_steps.some((step) => step.includes('restart_app')))
  } finally {
    rmSync(caDir, { recursive: true, force: true })
  }
}

async function testInMemoryProxyWithPersistentCa(): Promise<void> {
  const caDir = mkdtempSync(path.join(tmpdir(), 'mcp-inmem-persist-'))
  const originCa = createEphemeralCa('Origin CA', 15)
  const leaf = originCa.issueLeafCert(['persist.local'])
  const originSrv = https.createServer({ key: leaf.keyPem, cert: `${leaf.certPem}\n${originCa.certPem}` }, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  const session = new HttpTraceSession({
    sessionId: 'inmem-persist', platform: 'android', deviceId: 'emulator-5554', attribution: 'device_proxy_unattributed',
    includeHeaders: false, includeBodies: true, maxHeaders: 32, maxBodyBytes: 4096, maxEvents: 50
  })
  const proxy = await startEmbeddedHttpProxy({
    session,
    caMode: 'persistent',
    caDir,
    upstreamCaPem: originCa.certPem,
    listenTcp: false,
    inMemoryOriginConnect: () => {
      const [c, s] = createCompatibleDuplexPair()
      const decorate = (st: typeof c) => Object.assign(st, { setTimeout: () => st, setNoDelay: () => st, setKeepAlive: () => st })
      originSrv.emit('connection', decorate(s))
      return decorate(c) as unknown as import('node:net').Socket
    }
  })
  try {
    await new Promise<void>((resolve, reject) => {
      const connectReq = http.request({
        host: '127.0.0.1', port: 8888, method: 'CONNECT', path: 'persist.local:8443',
        createConnection: () => proxy.connectInMemory()
      })
      connectReq.on('error', reject)
      connectReq.on('connect', (res, sock) => {
        assert.equal(res.statusCode, 200)
        const tlsSock = tls.connect({ socket: sock, servername: 'persist.local', ca: [proxy.ca.certPem] })
        const req = https.request({
          host: 'persist.local', port: 8443, method: 'GET', path: '/v1/ping',
          createConnection: () => tlsSock
        }, (httpRes) => {
          assert.equal(httpRes.statusCode, 200)
          httpRes.resume()
          httpRes.on('end', resolve)
        })
        req.on('error', reject)
        req.end()
      })
      connectReq.end()
    })
    assert.equal(session.query({ statusClass: '2xx' }).events.length, 1)
  } finally {
    await proxy.close()
    originCa.destroy()
  }
  assert.equal(existsSync(proxy.ca.leafWorkDir), false)
  assert.equal(existsSync(proxy.ca.certPath), true)
  rmSync(caDir, { recursive: true, force: true })
}

testCaModeValidation()
testPersistentCaLifecycleAndRecovery()
await testExpiredLeafCacheRefresh()
await testManagerPersistentReuseAndGuidance()
await testInMemoryProxyWithPersistentCa()
console.log('http-trace-persistent-ca unit tests passed')
