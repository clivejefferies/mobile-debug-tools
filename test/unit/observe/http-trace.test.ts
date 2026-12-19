import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import type { ChildProcess } from 'node:child_process'
import { PassThrough, duplexPair } from 'node:stream'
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
  startEmbeddedHttpProxy,
  type HttpTraceManagerDeps
} from '../../../src/observe/network/http-trace/index.js'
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

function testRedactionFilteringAndBounds(): void {
  assert.equal(
    redactUrl('https://user:pass@api.example.com/v1/items?token=abc&id=7&api_key=xyz'),
    'https://[REDACTED]@api.example.com/v1/items?token=[REDACTED]&id=7&api_key=[REDACTED]'
  )

  const session = new HttpTraceSession({
    sessionId: 'unit-filter',
    platform: 'android',
    deviceId: 'emu-1',
    attribution: 'device_proxy_unattributed',
    includeHeaders: true,
    includeBodies: true,
    maxHeaders: 3,
    maxBodyBytes: 128,
    maxEvents: 3
  })

  session.record({
    method: 'POST',
    url: 'https://api.example.com/orders?token=secret-q1&orderId=1',
    statusCode: 201,
    startedAtMs: 1000,
    completedAtMs: 1045,
    requestHeaders: {
      Authorization: 'Bearer secret-b1',
      Cookie: 'sid=secret-c1',
      'Content-Type': 'application/json',
      'X-Dropped': 'ignored'
    },
    responseHeaders: { 'Set-Cookie': 'session=secret-sc1', 'Content-Type': 'application/json' },
    requestBody: Buffer.from('{"apiKey":"secret-k1","qty":1}'),
    responseBody: Buffer.from('{"access_token":"secret-at1","ok":true}')
  })
  session.associateActionWindow('mcp-sess', 'act-1', 990, 1100)

  session.record({
    method: 'GET',
    url: 'https://api.example.com/blob',
    statusCode: 200,
    startedAtMs: 1200,
    completedAtMs: 1210,
    responseHeaders: { 'Content-Type': 'application/octet-stream' },
    responseBody: Buffer.from([0x89, 0x50, 0x00, 0xff])
  })
  session.record({
    method: 'GET',
    url: 'https://api.example.com/large',
    statusCode: 500,
    startedAtMs: 1300,
    completedAtMs: 1320,
    responseHeaders: { 'Content-Type': 'text/plain' },
    responseBody: Buffer.from(`Bearer secret-large\n${'A'.repeat(400)}`)
  })
  // Evicts the oldest event (POST /orders)
  session.record({
    method: 'CONNECT',
    url: 'https://api.example.com:443',
    statusCode: null,
    networkError: 'tls_handshake_failed',
    errorDetail: 'untrusted CA',
    startedAtMs: 1400,
    completedAtMs: 1410
  })

  const full = session.query()
  assert.equal(full.eventCount, 3)
  assert.equal(full.droppedEvents, 1)
  assert.equal(full.tlsHandshakeFailures, 1)
  assert.equal(full.truncated, true)
  assert.equal(full.events[0].responseBody?.omittedReason, 'binary_content_type')
  assert.equal(full.events[1].responseBody?.truncated, true)

  const errs = session.query({ statusClass: 'error' })
  assert.equal(errs.events.length, 1)
  assert.equal(errs.events[0].networkError, 'tls_handshake_failed')

  const only5xx = session.query({ statusClass: '5xx', urlContains: 'LARGE' })
  assert.equal(only5xx.events.length, 1)
  assert.equal(only5xx.events[0].statusCode, 500)

  const serialized = JSON.stringify(full)
  for (const s of ['secret-q1', 'secret-b1', 'secret-c1', 'secret-sc1', 'secret-k1', 'secret-at1', 'secret-large']) {
    assert.ok(!serialized.includes(s), `Raw secret leaked: ${s}`)
  }
}

async function testManagerGuardsAndLifecycle(): Promise<void> {
  const adbCalls: string[][] = []
  const simctlCalls: string[][] = []
  let androidProxyValue = 'null'
  let simFlag = true
  let fakeStdout: PassThrough | null = null
  let proxyClosed = 0
  let caDestroyed = false

  const deps: HttpTraceManagerDeps = {
    async resolveDevice(platform, deviceId) {
      return { id: deviceId ?? (platform === 'android' ? 'emulator-5554' : 'sim-1'), platform, simulator: simFlag }
    },
    execAdb(args) {
      adbCalls.push(args)
      if (args.join(' ') === 'shell settings get global http_proxy') return androidProxyValue
      return ''
    },
    execSimctl(args) {
      simctlCalls.push(args)
      return ''
    },
    hasOpenssl: () => true,
    spawnStream() {
      const proc = new EventEmitter() as ChildProcess
      fakeStdout = new PassThrough()
      proc.stdout = fakeStdout
      proc.kill = () => true
      return proc
    },
    async startProxy(session) {
      caDestroyed = false
      return {
        port: 49999,
        session,
        ca: {
          directory: '/tmp/fake-ca',
          certPem: 'PEM',
          certPath: '/tmp/fake-ca/ca.cert.pem',
          spkiSha256Base64: 'pin123',
          certSha256Hex: 'hex123',
          validFromIso: '2026-12-19T00:00:00Z',
          validUntilIso: '2026-12-19T00:15:00Z',
          issueLeafCert: () => { throw new Error('unused') },
          isDestroyed: () => caDestroyed,
          destroy: () => { caDestroyed = true }
        },
        connectInMemory: () => { throw new Error('unused') },
        close: async () => {
          proxyClosed += 1
          caDestroyed = true
        }
      }
    }
  }

  const mgr = new HttpTraceManager(deps)

  // Physical iOS proxy mode rejected
  simFlag = false
  const physIos = await mgr.start(validateStartHttpTraceInput({ platform: 'ios', mode: 'proxy' }))
  assert.equal(physIos.success, false)
  assert.equal(physIos.failure_code, 'UNSUPPORTED_PLATFORM')
  simFlag = true

  // Existing Android proxy refused
  androidProxyValue = '10.0.0.5:8080'
  const blocked = await mgr.start(validateStartHttpTraceInput({ platform: 'android', mode: 'proxy' }))
  assert.equal(blocked.success, false)
  assert.equal(blocked.failure_code, 'USER_PROXY_ACTIVE')
  androidProxyValue = 'null'

  // Start Android proxy, reject duplicate and conflict, stop cleanly & idempotently
  const started = await mgr.start(validateStartHttpTraceInput({ platform: 'android', mode: 'proxy', sessionId: 'tr-1' }))
  assert.equal(started.success, true)
  assert.equal(started.proxy?.port, 49999)
  assert.equal(started.attribution, 'device_proxy_unattributed')

  const dup = await mgr.start(validateStartHttpTraceInput({ platform: 'android', mode: 'proxy', sessionId: 'tr-1' }))
  assert.equal(dup.failure_code, 'DUPLICATE_SESSION')
  const conflict = await mgr.start(validateStartHttpTraceInput({ platform: 'android', mode: 'proxy', sessionId: 'tr-2' }))
  assert.equal(conflict.failure_code, 'DEVICE_PROXY_CONFLICT')

  const stopped = await mgr.stop('tr-1')
  assert.equal(stopped.success, true)
  assert.equal(stopped.status, 'stopped')
  assert.equal(stopped.cleanup?.proxy_restored, true)
  assert.equal(stopped.cleanup?.reverse_removed, true)
  assert.equal(stopped.cleanup?.ca_destroyed, true)
  assert.equal(proxyClosed, 1)
  assert.ok(adbCalls.some((c) => c.join(' ') === 'shell settings put global http_proxy :0'))
  assert.ok(adbCalls.some((c) => c.join(' ') === 'reverse --remove tcp:49999'))

  // Idempotent stop
  const stoppedAgain = await mgr.stop('tr-1')
  assert.equal(stoppedAgain.success, true)
  assert.equal(proxyClosed, 1)

  // Instrumentation stream ingestion + redaction
  const instr = await mgr.start(validateStartHttpTraceInput({
    platform: 'android',
    mode: 'instrumentation',
    appId: 'com.example.app',
    sessionId: 'tr-instr',
    includeHeaders: true,
    includeBodies: true
  }))
  assert.equal(instr.success, true)
  assert.ok(fakeStdout)
  const line = `I MCPHttp : ${HTTP_TRACE_INSTRUMENTATION_PREFIX}${JSON.stringify({
    method: 'POST',
    url: 'https://api.example.com/login?token=raw-tok',
    statusCode: 200,
    startedAtMs: 100,
    completedAtMs: 155,
    appId: 'com.example.app',
    pid: 4242,
    requestHeaders: { Authorization: 'Bearer raw-hdr' }
  })}\n`
  fakeStdout.write(line)
  await new Promise((r) => setTimeout(r, 20))

  const snap = mgr.get({ sessionId: 'tr-instr' })
  assert.equal(snap.event_count, 1)
  assert.equal(snap.events[0].pid, 4242)
  assert.equal(snap.events[0].requestHeaders?.authorization, '[REDACTED]')
  assert.ok(!JSON.stringify(snap).includes('raw-tok'))
  assert.ok(!JSON.stringify(snap).includes('raw-hdr'))
  const stopInstr = await mgr.stop('tr-instr')
  assert.equal(stopInstr.cleanup?.stream_stopped, true)

  // iOS Simulator proxy uses simctl keychain add-root-cert and never calls reset
  const iosStart = await mgr.start(validateStartHttpTraceInput({ platform: 'ios', mode: 'proxy', sessionId: 'tr-ios' }))
  assert.equal(iosStart.success, true)
  assert.ok(simctlCalls.some((c) => c[0] === 'keychain' && c[2] === 'add-root-cert'))
  assert.ok(!simctlCalls.some((c) => c.includes('reset')))
  await mgr.shutdown()

  // Missing session returns not_found
  assert.equal(mgr.get({ sessionId: 'missing' }).status, 'not_found')
  assert.equal((await mgr.stop('missing')).status, 'not_found')
}

async function testInMemoryProxyAndMcpHandlers(): Promise<void> {
  const originCa = createEphemeralCa('Unit Origin CA', 15)
  const leaf = originCa.issueLeafCert(['origin.local'])
  const originSrv = https.createServer({ key: leaf.keyPem, cert: `${leaf.certPem}\n${originCa.certPem}` }, (req, res) => {
    res.writeHead(201, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, access_token: 'origin-secret-99' }))
  })
  const session = new HttpTraceSession({
    sessionId: 'inmem-proxy',
    platform: 'ios',
    deviceId: 'sim-unit',
    attribution: 'app_scoped_proxy',
    includeHeaders: true,
    includeBodies: true,
    maxHeaders: 32,
    maxBodyBytes: 4096,
    maxEvents: 50
  })
  const proxy = await startEmbeddedHttpProxy({
    session,
    upstreamCaPem: originCa.certPem,
    listenTcp: false,
    inMemoryOriginConnect: () => {
      const [c, s] = duplexPair()
      const decorate = (st: typeof c) => Object.assign(st, { setTimeout: () => st, setNoDelay: () => st, setKeepAlive: () => st })
      originSrv.emit('connection', decorate(s))
      return decorate(c) as unknown as import('node:net').Socket
    }
  })

  try {
    await new Promise<void>((resolve, reject) => {
      const connectReq = http.request({
        host: '127.0.0.1',
        port: 8888,
        method: 'CONNECT',
        path: 'origin.local:8443',
        createConnection: () => proxy.connectInMemory()
      })
      connectReq.on('error', reject)
      connectReq.on('connect', (res, sock) => {
        assert.equal(res.statusCode, 200)
        const tlsSock = tls.connect({ socket: sock, servername: 'origin.local', ca: [proxy.ca.certPem] })
        const req = https.request({
          host: 'origin.local',
          port: 8443,
          method: 'POST',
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

  // Verify MCP handler registration for missing session
  const getResp = await handleToolCall('get_http_trace', { sessionId: 'does-not-exist' })
  const getJson = JSON.parse(getResp.content[0].text!) as { status: string }
  assert.equal(getJson.status, 'not_found')

  const stopResp = await handleToolCall('stop_http_trace', { sessionId: 'does-not-exist' })
  const stopJson = JSON.parse(stopResp.content[0].text!) as { status: string }
  assert.equal(stopJson.status, 'not_found')

  // Verify direct parser helper handles invalid JSON cleanly
  assert.equal(parseInstrumentationLine('MCP_HTTP_INSTRUMENTATION {bad json', session), null)
}

testContractValidation()
testRedactionFilteringAndBounds()
await testManagerGuardsAndLifecycle()
await testInMemoryProxyAndMcpHandlers()
console.log('http-trace unit tests passed')
