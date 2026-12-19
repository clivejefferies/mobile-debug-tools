import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import type { ChildProcess } from 'node:child_process'
import { PassThrough } from 'node:stream'
import {
  HTTP_TRACE_INSTRUMENTATION_PREFIX,
  validateGetHttpTraceInput,
  validateStartHttpTraceInput,
  validateStopHttpTraceInput
} from '../../../src/contracts/http-trace.js'
import {
  createEphemeralCa,
  HttpTraceManager,
  HttpTraceSession,
  parseInstrumentationLine,
  redactUrl,
  sanitizeBody,
  startEmbeddedHttpProxy,
  type HttpTraceManagerDeps
} from '../../../src/observe/network/http-trace/index.js'
import {
  createCompatibleDuplexPair,
  parseConnectAuthority
} from '../../../src/observe/network/http-trace/proxy.js'
import { handleToolCall } from '../../../src/server/handlers/tool-handlers.js'

function testContractValidation(): void {
  const start = validateStartHttpTraceInput({ platform: 'android' })
  assert.equal(start.mode, 'proxy')
  assert.equal(start.includeHeaders, false)
  assert.equal(start.includeBodies, false)
  assert.equal(start.maxEvents, 200)
  assert.equal(start.maxBodyBytes, 4096)
  assert.equal(start.maxHeaders, 32)

  assert.throws(() => validateStartHttpTraceInput({ platform: 'windows' }), /INVALID_ARGUMENT/)
  assert.throws(() => validateStartHttpTraceInput({ platform: 'android', mode: 'mitm' }), /INVALID_ARGUMENT/)
  assert.throws(() => validateStartHttpTraceInput({ platform: 'android', mode: 'instrumentation' }), /appId is required/)
  assert.throws(() => validateStartHttpTraceInput({ platform: 'android', maxEvents: 501 }), /INVALID_ARGUMENT/)
  assert.throws(() => validateStartHttpTraceInput({ platform: 'android', maxBodyBytes: 100 }), /INVALID_ARGUMENT/)
  assert.throws(() => validateGetHttpTraceInput({}), /INVALID_ARGUMENT/)
  assert.throws(() => validateGetHttpTraceInput({ sessionId: 's1', statusClass: '6xx' }), /INVALID_ARGUMENT/)
  assert.throws(() => validateStopHttpTraceInput({}), /INVALID_ARGUMENT/)

  const parsedGet = validateGetHttpTraceInput({ sessionId: 's1', method: 'post', statusClass: '2xx', limit: 10 })
  assert.equal(parsedGet.method, 'POST')
  assert.equal(parsedGet.statusClass, '2xx')
  assert.equal(parsedGet.limit, 10)
}

function testRedactionEdgeCasesAndFiltering(): void {
  // Query before fragment + OAuth fragment redaction
  assert.equal(
    redactUrl('https://example.test/items?id=7#details'),
    'https://example.test/items?id=7#details'
  )
  assert.equal(
    redactUrl('https://user:pass@api.example.com/cb?token=abc&id=7#access_token=frag-secret&state=ok'),
    'https://[REDACTED]@api.example.com/cb?token=[REDACTED]&id=7#access_token=[REDACTED]&state=ok'
  )

  // camelCase JSON secrets + form-urlencoded secrets
  const camelBody = sanitizeBody(
    Buffer.from(JSON.stringify({
      accessToken: 'cc-1', refreshToken: 'cc-2', clientSecret: 'cc-3',
      authToken: 'cc-4', sessionId: 'cc-5', ok: 'visible'
    })),
    'application/json',
    4096
  )
  for (const s of ['cc-1', 'cc-2', 'cc-3', 'cc-4', 'cc-5']) {
    assert.ok(!camelBody.preview?.includes(s), `camelCase secret leaked: ${s}`)
  }
  assert.ok(camelBody.preview?.includes('"ok":"visible"'))

  const formBody = sanitizeBody(
    Buffer.from('grant_type=refresh_token&refresh_token=form-1&client_secret=form-2&id_token=form-3'),
    'application/x-www-form-urlencoded',
    4096
  )
  for (const s of ['form-1', 'form-2', 'form-3']) {
    assert.ok(!formBody.preview?.includes(s), `form secret leaked: ${s}`)
  }

  // Long JSON secret cut before closing quote + non-string scalar secret in partial JSON
  const longPwd = 'P'.repeat(600)
  const cutJson = sanitizeBody(
    Buffer.from(`{"password":"${longPwd}","after":"x"}`),
    'application/json',
    256
  )
  assert.ok(!cutJson.preview?.includes('PPPPPPPP'), `Truncated JSON password prefix leaked: ${cutJson.preview}`)

  const scalarCutJson = sanitizeBody(
    Buffer.from(`{"password":123456,"padding":"${'A'.repeat(600)}"}`),
    'application/json',
    256
  )
  assert.ok(!scalarCutJson.preview?.includes('123456'), `Non-string partial JSON secret leaked: ${scalarCutJson.preview}`)

  // Multi-byte UTF-8 truncation must stay <= maxBodyBytes without broken surrogate/replacement expansion
  const emojiText = '😀'.repeat(100) // 400 UTF-8 bytes
  const emojiCut = sanitizeBody(Buffer.from(emojiText, 'utf8'), 'text/plain', 257)
  assert.equal(emojiCut.truncated, true)
  assert.ok(Buffer.byteLength(emojiCut.preview ?? '', 'utf8') <= 257)
  assert.ok(!emojiCut.preview?.includes('\uFFFD'))

  // IPv6 authority parsing
  assert.deepEqual(parseConnectAuthority('[::1]:443'), { host: '::1', port: 443 })
  assert.deepEqual(parseConnectAuthority('[2001:db8::1]:8443'), { host: '2001:db8::1', port: 8443 })
  assert.deepEqual(parseConnectAuthority('example.com:8080'), { host: 'example.com', port: 8080 })

  // Unattributed device proxy must never assign appId/pid, and errorDetail must redact URL query secrets
  const unattrSession = new HttpTraceSession({
    sessionId: 'unit-unattr',
    platform: 'android',
    deviceId: 'emu-1',
    attribution: 'device_proxy_unattributed',
    appId: 'com.requested.app',
    includeHeaders: true,
    includeBodies: true,
    maxHeaders: 3,
    maxBodyBytes: 128,
    maxEvents: 3
  })
  const evt = unattrSession.record({
    method: 'POST',
    url: 'https://api.example.com/orders?token=secret-q1&orderId=1',
    statusCode: null,
    networkError: 'upstream_connection_error',
    errorDetail: 'Failed calling https://api.example.com/orders?api_key=err-secret-99&id=1',
    startedAtMs: 1000,
    completedAtMs: 1045,
    appId: 'com.should.not.stick',
    pid: 1234
  })
  assert.equal(evt.appId, null)
  assert.equal(evt.pid, null)
  assert.ok(!evt.errorDetail?.includes('err-secret-99'))

  // URL-bearing headers (e.g. Location, Referer) must redact query/fragment credentials
  const hdrRes = unattrSession.record({
    method: 'GET',
    url: 'https://api.example.com/start',
    statusCode: 302,
    startedAtMs: 1100,
    completedAtMs: 1110,
    responseHeaders: { Location: 'https://example.test/callback?code=opaque-code-77#access_token=frag-88' }
  })
  assert.ok(!hdrRes.responseHeaders?.location?.includes('opaque-code-77'))
  assert.ok(!hdrRes.responseHeaders?.location?.includes('frag-88'))

  // IPv6 URL credentials inside errorDetail must stay intact and redact password
  const ipv6Err = unattrSession.record({
    method: 'GET',
    url: 'https://[::1]/orders',
    statusCode: null,
    networkError: 'upstream_connection_error',
    errorDetail: 'Failed calling https://alice:ipv6-secret-pwd@[::1]/orders?token=ipv6-q-secret',
    startedAtMs: 1200,
    completedAtMs: 1210
  })
  assert.ok(!ipv6Err.errorDetail?.includes('ipv6-secret-pwd'))
  assert.ok(!ipv6Err.errorDetail?.includes('ipv6-q-secret'))
}

async function testManagerGuardsRetriesAndScoping(): Promise<void> {
  const adbCalls: Array<{ executable?: string; args: string[] }> = []
  const simctlCalls: Array<{ executable?: string; args: string[] }> = []
  let androidProxyValue = 'null'
  let simFlag = true
  let failNextProxyRestore = false
  let fakeStdout: PassThrough | null = null
  let fakeChild: ChildProcess | null = null
  let proxyClosed = 0
  let caDestroyed = false
  const allowedPids = new Set<number>([4242])

  const deps: HttpTraceManagerDeps = {
    async resolveDevice(platform, deviceId) {
      return { id: deviceId ?? (platform === 'android' ? 'emulator-5554' : 'sim-1'), platform, simulator: simFlag }
    },
    getAdbExecutable: () => '/custom/adb',
    getXcrunExecutable: () => '/custom/xcrun',
    execAdb(args, _deviceId, executable) {
      adbCalls.push({ executable, args })
      if (args.join(' ') === 'shell settings get global http_proxy') return androidProxyValue
      if (args.slice(0, 4).join(' ') === 'shell settings put global' && args[4] === 'http_proxy') {
        if (failNextProxyRestore && args[5] === ':0') {
          failNextProxyRestore = false
          throw new Error('device offline')
        }
        androidProxyValue = args[5] ?? ':0'
      }
      return ''
    },
    execSimctl(args, executable) {
      simctlCalls.push({ executable, args })
      return ''
    },
    resolveAndroidAppPids: () => new Set(allowedPids),
    hasOpenssl: () => true,
    spawnStream() {
      const proc = new EventEmitter() as ChildProcess
      fakeStdout = new PassThrough()
      proc.stdout = fakeStdout
      Object.defineProperty(proc, 'exitCode', { value: null, writable: true })
      Object.defineProperty(proc, 'signalCode', { value: null, writable: true })
      proc.kill = () => {
        setTimeout(() => {
          (proc as { exitCode: number | null }).exitCode = 0
          proc.emit('close', 0, null)
        }, 5)
        return true
      }
      fakeChild = proc
      queueMicrotask(() => proc.emit('spawn'))
      return proc
    },
    async startProxy(session) {
      await new Promise((r) => setTimeout(r, 15))
      caDestroyed = false
      return {
        port: 49999,
        session,
        ca: {
          directory: '/tmp/fake-ca', certPem: 'PEM', certPath: '/tmp/fake-ca/ca.cert.pem',
          spkiSha256Base64: 'pin123', certSha256Hex: 'hex123',
          validFromIso: '2026-12-19T00:00:00Z', validUntilIso: '2026-12-19T00:15:00Z',
          issueLeafCert: () => { throw new Error('unused') },
          isDestroyed: () => caDestroyed,
          destroy: () => { caDestroyed = true }
        },
        connectInMemory: () => { throw new Error('unused') },
        close: async () => { proxyClosed += 1; caDestroyed = true }
      }
    },
    resolveActionRef(ref, device) {
      if (ref.actionId === 'act-good' && device.id === 'emulator-5554') {
        return { status: 'explicit', sessionId: ref.sessionId, actionId: ref.actionId, startedAtMs: 90, endedAtMs: 200 }
      }
      return { status: 'unavailable', reason: 'ACTION_UNAVAILABLE' }
    }
  }

  const mgr = new HttpTraceManager(deps)

  // Physical iOS rejected in BOTH proxy and instrumentation modes
  simFlag = false
  assert.equal((await mgr.start(validateStartHttpTraceInput({ platform: 'ios', mode: 'proxy' }))).failure_code, 'UNSUPPORTED_PLATFORM')
  assert.equal((await mgr.start(validateStartHttpTraceInput({ platform: 'ios', mode: 'instrumentation', appId: 'com.ios.app' }))).failure_code, 'UNSUPPORTED_PLATFORM')
  simFlag = true

  // Existing Android proxy refused
  androidProxyValue = '10.0.0.5:8080'
  assert.equal((await mgr.start(validateStartHttpTraceInput({ platform: 'android', mode: 'proxy' }))).failure_code, 'USER_PROXY_ACTIVE')
  androidProxyValue = 'null'

  // Concurrent start_http_trace on same device: second must fail with DEVICE_PROXY_CONFLICT
  const [firstStart, secondStart] = await Promise.all([
    mgr.start(validateStartHttpTraceInput({ platform: 'android', mode: 'proxy', sessionId: 'tr-1' })),
    mgr.start(validateStartHttpTraceInput({ platform: 'android', mode: 'proxy', sessionId: 'tr-2' }))
  ])
  assert.equal(firstStart.success, true)
  assert.equal(secondStart.failure_code, 'DEVICE_PROXY_CONFLICT')
  assert.ok(adbCalls.some((c) => c.executable === '/custom/adb' && c.args.includes('--no-rebind')))

  // Failed stop cleanup must NOT cache failure; retry on second stop succeeds
  failNextProxyRestore = true
  const failedStop = await mgr.stop('tr-1')
  assert.equal(failedStop.success, false)
  assert.equal(failedStop.cleanup?.proxy_restored, false)
  assert.equal((failedStop.cleanup?.warnings.length ?? 0) > 0, true)

  const retriedStop = await mgr.stop('tr-1')
  assert.equal(retriedStop.success, true)
  assert.equal(retriedStop.cleanup?.proxy_restored, true)
  assert.equal(proxyClosed, 1)

  // Android instrumentation: PID ownership + appId filter + real actionRef resolution
  const instr = await mgr.start(validateStartHttpTraceInput({
    platform: 'android', mode: 'instrumentation', appId: 'com.example.app',
    sessionId: 'tr-instr', includeHeaders: true, includeBodies: true
  }))
  assert.equal(instr.success, true)
  assert.ok(fakeStdout && fakeChild)
  // Foreign PID line (9999) must be ignored
  fakeStdout.write(`12-19 12:00:00.000  9999  9999 I MCPHttp : ${HTTP_TRACE_INSTRUMENTATION_PREFIX}${JSON.stringify({
    method: 'GET', url: 'https://foreign.test/secret', statusCode: 200, startedAtMs: 100, completedAtMs: 120, appId: 'com.example.app', pid: 9999
  })}\n`)
  // Owned PID line (4242) accepted
  fakeStdout.write(`12-19 12:00:00.100  4242  4242 I MCPHttp : ${HTTP_TRACE_INSTRUMENTATION_PREFIX}${JSON.stringify({
    method: 'POST', url: 'https://api.example.com/login?token=raw-tok', statusCode: 200,
    startedAtMs: 100, completedAtMs: 155, appId: 'com.example.app', pid: 4242,
    requestHeaders: { Authorization: 'Bearer raw-hdr' }
  })}\n`)
  await new Promise((r) => setTimeout(r, 20))

  const snap = mgr.get({ sessionId: 'tr-instr' }, { sessionId: 'sess-1', actionId: 'act-good' })
  assert.equal(snap.event_count, 1)
  assert.equal(snap.events[0].pid, 4242)
  assert.equal(snap.events[0].actionAssociation?.actionId, 'act-good')
  assert.equal(snap.action_ref?.status, 'explicit')

  const badRefSnap = mgr.get({ sessionId: 'tr-instr' }, { sessionId: 'sess-1', actionId: 'act-missing' })
  assert.equal(badRefSnap.event_count, 1)
  assert.equal(badRefSnap.action_ref?.status, 'unavailable')

  const stopInstr = await mgr.stop('tr-instr')
  assert.equal(stopInstr.cleanup?.stream_stopped, true)

  // iOS Simulator proxy uses custom xcrun and never calls reset
  const iosStart = await mgr.start(validateStartHttpTraceInput({ platform: 'ios', mode: 'proxy', sessionId: 'tr-ios' }))
  assert.equal(iosStart.success, true)
  assert.ok(simctlCalls.some((c) => c.executable === '/custom/xcrun' && c.args[0] === 'keychain' && c.args[2] === 'add-root-cert'))
  assert.ok(!simctlCalls.some((c) => c.args.includes('reset')))
  await mgr.shutdown()
}

async function testInMemoryProxyAndMcpHandlers(): Promise<void> {
  const originCa = createEphemeralCa('Unit Origin CA', 15)
  const leaf = originCa.issueLeafCert(['origin.local'])
  const originSrv = https.createServer({ key: leaf.keyPem, cert: `${leaf.certPem}\n${originCa.certPem}` }, (_req, res) => {
    res.writeHead(201, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, accessToken: 'origin-secret-99' }))
  })
  const session = new HttpTraceSession({
    sessionId: 'inmem-proxy', platform: 'ios', deviceId: 'sim-unit', attribution: 'app_scoped_proxy',
    includeHeaders: true, includeBodies: true, maxHeaders: 32, maxBodyBytes: 4096, maxEvents: 50
  })
  const proxy = await startEmbeddedHttpProxy({
    session,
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
        host: '127.0.0.1', port: 8888, method: 'CONNECT', path: 'origin.local:8443',
        createConnection: () => proxy.connectInMemory()
      })
      connectReq.on('error', reject)
      connectReq.on('connect', (res, sock) => {
        assert.equal(res.statusCode, 200)
        const tlsSock = tls.connect({ socket: sock, servername: 'origin.local', ca: [proxy.ca.certPem] })
        const req = https.request({
          host: 'origin.local', port: 8443, method: 'POST',
          path: '/api/items?token=req-secret-11',
          headers: { Authorization: 'Bearer req-secret-22' },
          createConnection: () => tlsSock
        }, (httpRes) => {
          assert.equal(httpRes.statusCode, 201)
          httpRes.resume()
          httpRes.on('end', resolve)
        })
        req.on('error', reject)
        req.end()
      })
      connectReq.end()
    })
    const q = session.query({ statusClass: '2xx' })
    assert.equal(q.events.length, 1)
    assert.ok(!JSON.stringify(q).includes('origin-secret-99'))
    assert.ok(!JSON.stringify(q).includes('req-secret-11'))
    assert.ok(!JSON.stringify(q).includes('req-secret-22'))
  } finally {
    await proxy.close()
    originCa.destroy()
  }
  assert.equal(existsSync(proxy.ca.directory), false)

  // Verify MCP handler returns structured INVALID_ARGUMENT + setup_guidance on invalid start
  const badStartResp = await handleToolCall('start_http_trace', { platform: 'android', mode: 'instrumentation' })
  const badStartJson = JSON.parse(badStartResp.content[0].text!) as { success: boolean; failure_code: string; setup_guidance?: { summary: string } }
  assert.equal(badStartJson.success, false)
  assert.equal(badStartJson.failure_code, 'INVALID_ARGUMENT')
  assert.ok(badStartJson.setup_guidance?.summary)

  const getResp = await handleToolCall('get_http_trace', { sessionId: 'does-not-exist' })
  const getJson = JSON.parse(getResp.content[0].text!) as { status: string }
  assert.equal(getJson.status, 'not_found')

  const stopResp = await handleToolCall('stop_http_trace', { sessionId: 'does-not-exist' })
  const stopJson = JSON.parse(stopResp.content[0].text!) as { status: string }
  assert.equal(stopJson.status, 'not_found')

  assert.equal(parseInstrumentationLine('MCP_HTTP_INSTRUMENTATION {bad json', session), null)
}

testContractValidation()
testRedactionEdgeCasesAndFiltering()
await testManagerGuardsRetriesAndScoping()
await testInMemoryProxyAndMcpHandlers()
console.log('http-trace unit tests passed')
