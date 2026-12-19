import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import type net from 'node:net'
import tls from 'node:tls'
import {
  computeSpkiSha256Base64,
  HttpCaptureSession,
  HttpCaptureSessionRegistry,
  INSTRUMENTATION_PREFIX,
  parseDebugInstrumentationLine,
  redactUrl,
  startControlledHttpsOrigin,
  startEmbeddedHttpsProxy
} from '../../device/automated/observe/http-inspection-support.js'

function proxyConnectHttpsRequest(options: {
  createProxyConnection: () => net.Socket
  targetHost: string
  targetPort: number
  method: string
  path: string
  headers?: Record<string, string>
  body?: string
  trustedCaPem?: string
  pinnedSpkiSha256?: string
}): Promise<{ statusCode: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const connectReq = http.request({
      host: '127.0.0.1',
      port: 8888,
      method: 'CONNECT',
      path: `${options.targetHost}:${options.targetPort}`,
      createConnection: () => options.createProxyConnection()
    })
    connectReq.on('error', reject)
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy()
        reject(new Error(`CONNECT failed: ${res.statusCode}`))
        return
      }
      const tlsSock = tls.connect({
        socket,
        servername: options.targetHost,
        ca: options.trustedCaPem ? [options.trustedCaPem] : undefined,
        checkServerIdentity: (host, cert) => {
          const defaultErr = tls.checkServerIdentity(host, cert)
          if (defaultErr) return defaultErr
          if (options.pinnedSpkiSha256) {
            const pem = `-----BEGIN CERTIFICATE-----\n${cert.raw.toString('base64').match(/.{1,64}/g)?.join('\n')}\n-----END CERTIFICATE-----`
            const actualSpki = computeSpkiSha256Base64(pem)
            if (actualSpki !== options.pinnedSpkiSha256) {
              return new Error(`SPKI_PIN_MISMATCH: expected ${options.pinnedSpkiSha256}, got ${actualSpki}`)
            }
          }
          return undefined
        }
      })

      const agent = new https.Agent()
      agent.createConnection = () => tlsSock

      const req = https.request(
        {
          host: options.targetHost,
          port: options.targetPort,
          method: options.method,
          path: options.path,
          headers: options.headers,
          agent
        },
        (httpRes) => {
          const chunks: Buffer[] = []
          httpRes.on('data', (c: Buffer) => chunks.push(c))
          httpRes.on('end', () => {
            resolve({ statusCode: httpRes.statusCode ?? 0, body: Buffer.concat(chunks) })
          })
        }
      )
      req.on('error', (err) => {
        tlsSock.destroy()
        socket.destroy()
        reject(err)
      })
      if (options.body) req.write(options.body)
      req.end()
    })
    connectReq.end()
  })
}

async function testRedactionAndBounds(): Promise<void> {
  const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
  assert.equal(
    redactUrl('https://alice:topsecret@origin.mobiledebug.test:8443/api/v1/orders?token=raw-q-secret&orderId=42&api_key=raw-api-key'),
    'https://[REDACTED]@origin.mobiledebug.test:8443/api/v1/orders?token=[REDACTED]&orderId=42&api_key=[REDACTED]'
  )

  // Default session: headers & bodies omitted
  const defaultSession = new HttpCaptureSession({
    sessionId: 'sess-default',
    platform: 'android',
    deviceId: 'emulator-5554',
    attribution: 'device_proxy_unattributed'
  })
  const defaultEvt = defaultSession.record({
    method: 'POST',
    url: 'https://origin.mobiledebug.test/api/v1/orders?token=query-secret-123&orderId=42',
    statusCode: 201,
    startedAtMs: 1000,
    completedAtMs: 1048,
    requestHeaders: { Authorization: 'Bearer req-secret-bearer', 'Content-Type': 'application/json' },
    responseHeaders: { 'Set-Cookie': 'session=resp-secret-cookie' },
    requestBody: Buffer.from('{"apiKey":"body-secret-key","item":"widget"}'),
    responseBody: Buffer.from('{"access_token":"resp-secret-token","status":"ok"}')
  })
  assert.equal(defaultEvt.requestHeaders, null)
  assert.equal(defaultEvt.responseHeaders, null)
  assert.equal(defaultEvt.requestBody, null)
  assert.equal(defaultEvt.responseBody, null)
  assert.equal(defaultEvt.durationMs, 48)
  assert.ok(!JSON.stringify(defaultSession.snapshot()).includes('secret'))

  // Opt-in bounded headers/bodies + ring buffer + action window
  const optInSession = new HttpCaptureSession({
    sessionId: 'sess-optin',
    platform: 'ios',
    deviceId: 'sim-1',
    attribution: 'app_scoped_proxy',
    appId: 'tools.mobiledebug.httpinspectionfixture',
    includeHeaders: true,
    includeBodies: true,
    maxHeaders: 3,
    maxBodyBytes: 128,
    maxEvents: 3
  })
  optInSession.beginActionWindow({ sessionId: 'mcp-sess-1', actionId: 'act-tap-9' }, 2000)

  const evt1 = optInSession.record({
    method: 'POST',
    url: 'https://origin.mobiledebug.test/api/v1/orders?access_token=raw-access-111&orderId=7',
    statusCode: 201,
    startedAtMs: 2010,
    completedAtMs: 2065,
    requestHeaders: {
      Authorization: 'Bearer raw-bearer-222',
      Cookie: 'sid=raw-cookie-333',
      'X-Trace': `trace-${jwt}`,
      'X-Extra-Dropped': 'dropped-header'
    },
    responseHeaders: {
      'Set-Cookie': 'session=raw-set-cookie-444',
      'Content-Type': 'application/json'
    },
    requestBody: Buffer.from('{"item":"widget","apiKey":"raw-body-apikey-555","password":"raw-password-666"}'),
    responseBody: Buffer.from('{"orderId":7,"access_token":"raw-resp-token-777","note":"Bearer raw-inline-888"}')
  })
  optInSession.endActionWindow('act-tap-9', 2100)

  assert.equal(evt1.headersTruncated, true)
  assert.equal(Object.keys(evt1.requestHeaders ?? {}).length, 3)
  assert.equal(evt1.requestHeaders?.authorization, '[REDACTED]')
  assert.equal(evt1.requestHeaders?.cookie, '[REDACTED]')
  assert.equal(evt1.requestHeaders?.['x-trace'], 'trace-[REDACTED]')
  assert.equal(evt1.responseHeaders?.['set-cookie'], '[REDACTED]')
  assert.deepEqual(evt1.actionAssociation, {
    sessionId: 'mcp-sess-1',
    actionId: 'act-tap-9',
    association: 'during_action_window',
    event_time_comparable: false,
    causality_note: 'Temporal association does not prove causal ownership.'
  })

  // Binary body elision
  const evtBin = optInSession.record({
    method: 'GET',
    url: 'https://origin.mobiledebug.test/api/v1/binary',
    statusCode: 200,
    startedAtMs: 2200,
    completedAtMs: 2210,
    responseHeaders: { 'Content-Type': 'application/octet-stream' },
    responseBody: Buffer.from([0x89, 0x50, 0x00, 0xff, 0x10])
  })
  assert.equal(evtBin.responseBody?.preview, null)
  assert.equal(evtBin.responseBody?.byteLength, 5)
  assert.equal(evtBin.responseBody?.omittedReason, 'binary_content_type')
  assert.equal(evtBin.actionAssociation, null)

  // Large payload truncation + ring buffer eviction (maxEvents = 3)
  optInSession.record({
    method: 'POST',
    url: 'https://origin.mobiledebug.test/api/v1/large',
    statusCode: 200,
    startedAtMs: 2300,
    completedAtMs: 2320,
    responseHeaders: { 'Content-Type': 'text/plain' },
    responseBody: Buffer.from(`Bearer raw-large-secret\n${'X'.repeat(600)}`)
  })
  optInSession.record({
    method: 'GET',
    url: 'https://origin.mobiledebug.test/api/v1/health',
    statusCode: 200,
    startedAtMs: 2400,
    completedAtMs: 2405
  })

  const snap = optInSession.snapshot()
  assert.equal(snap.events.length, 3)
  assert.equal(snap.droppedEvents, 1)
  const largeEvt = snap.events[1]
  assert.equal(largeEvt.responseBody?.truncated, true)
  assert.ok(Buffer.byteLength(largeEvt.responseBody?.preview ?? '', 'utf8') <= 128)

  const serialized = JSON.stringify(snap)
  for (const rawSecret of [
    'raw-access-111', 'raw-bearer-222', 'raw-cookie-333', jwt,
    'raw-set-cookie-444', 'raw-body-apikey-555', 'raw-password-666',
    'raw-resp-token-777', 'raw-inline-888', 'raw-large-secret'
  ]) {
    assert.ok(!serialized.includes(rawSecret), `Leaked secret in snapshot: ${rawSecret}`)
  }
}

async function testRegistryIsolationAndInstrumentation(): Promise<void> {
  const registry = new HttpCaptureSessionRegistry()
  const androidProxy = registry.create({
    sessionId: 's-android',
    platform: 'android',
    deviceId: 'emulator-5554',
    attribution: 'device_proxy_unattributed'
  })
  const iosProxy = registry.create({
    sessionId: 's-ios',
    platform: 'ios',
    deviceId: 'sim-booted',
    attribution: 'app_scoped_proxy',
    includeHeaders: true,
    includeBodies: true
  })

  // Concurrent second proxy session on same device must fail fast
  assert.throws(
    () => registry.create({
      sessionId: 's-android-conflict',
      platform: 'android',
      deviceId: 'emulator-5554',
      attribution: 'device_proxy_unattributed'
    }),
    /DEVICE_PROXY_CONFLICT/
  )

  // Instrumentation session on same device does not own device-wide proxy and can coexist
  const androidInstr = registry.create({
    sessionId: 's-android-instr',
    platform: 'android',
    deviceId: 'emulator-5554',
    attribution: 'app_instrumentation',
    includeHeaders: true,
    includeBodies: true
  })

  const line = `12-18 22:50:00.123  9912  9934 I MCPHttp : ${INSTRUMENTATION_PREFIX}${JSON.stringify({
    method: 'POST',
    url: 'https://10.0.2.2:9443/api/v1/orders?token=instr-secret-1&orderId=42',
    statusCode: 201,
    startedAtMs: 5000,
    completedAtMs: 5055,
    appId: 'tools.mobiledebug.httpinspectionfixture',
    pid: 9912,
    requestHeaders: { Authorization: 'Bearer instr-secret-2', 'Content-Type': 'application/json' },
    responseHeaders: { 'Content-Type': 'application/json' },
    requestBody: '{"apiKey":"instr-secret-3","qty":2}',
    responseBody: '{"orderId":42,"access_token":"instr-secret-4"}'
  })}`
  const parsed = parseDebugInstrumentationLine(line, androidInstr)
  assert.ok(parsed)
  assert.equal(parsed.pid, 9912)
  assert.equal(parsed.appId, 'tools.mobiledebug.httpinspectionfixture')
  assert.equal(parsed.attribution, 'app_instrumentation')
  assert.equal(androidProxy.snapshot().events.length, 0)
  assert.equal(iosProxy.snapshot().events.length, 0)
  assert.equal(androidInstr.snapshot().events.length, 1)
  assert.ok(!JSON.stringify(androidInstr.snapshot()).includes('instr-secret'))
}

async function testLiveHttpsMitmAndPinning(): Promise<void> {
  const origin = await startControlledHttpsOrigin({ listenTcp: false })
  const session = new HttpCaptureSession({
    sessionId: 's-live-mitm',
    platform: 'ios',
    deviceId: 'unit-client',
    attribution: 'app_scoped_proxy',
    includeHeaders: true,
    includeBodies: true
  })
  const proxy = await startEmbeddedHttpsProxy({
    session,
    upstreamCaPem: origin.ca.certPem,
    listenTcp: false,
    inMemoryOriginConnect: () => origin.connectInMemory()
  })
  const proxyCaDir = proxy.ca.directory
  const originCaDir = origin.ca.directory

  try {
    // 1. Trusted Proxy CA succeeds, redacts secrets, records non-zero duration
    const okRes = await proxyConnectHttpsRequest({
      createProxyConnection: () => proxy.connectInMemory(),
      targetHost: 'origin.mobiledebug.test',
      targetPort: origin.port,
      method: 'POST',
      path: '/api/v1/orders?token=live-query-secret&orderId=42',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer live-header-secret',
        Cookie: 'sid=live-cookie-secret'
      },
      body: JSON.stringify({ item: 'widget', apiKey: 'live-body-secret', qty: 2 }),
      trustedCaPem: proxy.ca.certPem
    })
    assert.equal(okRes.statusCode, 201)
    assert.equal(origin.getHitCounts()['POST /api/v1/orders'], 1)

    // 2. Untrusted CA (default trust store without Proxy CA) fails closed during TLS handshake
    await assert.rejects(
      () => proxyConnectHttpsRequest({
        createProxyConnection: () => proxy.connectInMemory(),
        targetHost: 'origin.mobiledebug.test',
        targetPort: origin.port,
        method: 'POST',
        path: '/api/v1/orders?orderId=99'
      })
    )

    // 3. Certificate-pinned client (pins Origin leaf SPKI) fails closed under Proxy MITM even when Proxy CA is trusted
    await assert.rejects(
      () => proxyConnectHttpsRequest({
        createProxyConnection: () => proxy.connectInMemory(),
        targetHost: 'origin.mobiledebug.test',
        targetPort: origin.port,
        method: 'POST',
        path: '/api/v1/orders?orderId=100',
        trustedCaPem: proxy.ca.certPem,
        pinnedSpkiSha256: origin.leaf.spkiSha256Base64
      }),
      /SPKI_PIN_MISMATCH/
    )

    // Allow close events on aborted sockets to settle
    await new Promise((r) => setTimeout(r, 40))

    const snap = session.snapshot()
    const orderEvt = snap.events.find((e) => e.method === 'POST' && e.statusCode === 201)
    assert.ok(orderEvt, 'Expected captured POST 201 event')
    assert.ok(orderEvt.durationMs >= 35, `Expected realistic server duration >= 35ms, got ${orderEvt.durationMs}`)
    assert.equal(
      orderEvt.url,
      `https://origin.mobiledebug.test:${origin.port}/api/v1/orders?token=[REDACTED]&orderId=42`
    )
    const failedHandshakes = snap.events.filter((e) => e.networkError === 'tls_handshake_failed')
    assert.ok(failedHandshakes.length >= 2, `Expected >=2 failed TLS handshakes recorded, got ${failedHandshakes.length}`)
    assert.ok(!JSON.stringify(snap).includes('live-query-secret'))
    assert.ok(!JSON.stringify(snap).includes('live-header-secret'))
    assert.ok(!JSON.stringify(snap).includes('live-body-secret'))
    assert.ok(!JSON.stringify(snap).includes('origin-secret-access-token'))
  } finally {
    await proxy.close()
    await origin.close()
  }

  // Verify ephemeral CA key directories are shredded and removed on close
  assert.equal(proxy.ca.isDestroyed(), true)
  assert.equal(origin.ca.isDestroyed(), true)
  assert.equal(existsSync(proxyCaDir), false)
  assert.equal(existsSync(originCaDir), false)
}

await testRedactionAndBounds()
await testRegistryIsolationAndInstrumentation()
await testLiveHttpsMitmAndPinning()
console.log('http-inspection-feasibility unit tests passed')
