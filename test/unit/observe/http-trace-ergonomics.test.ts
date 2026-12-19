import assert from 'node:assert/strict'
import {
  validateGetHttpTraceInput,
  validateStartHttpTraceInput
} from '../../../src/contracts/http-trace.js'
import {
  HttpTraceManager,
  HttpTraceSession,
  isSensitiveHeader,
  matchesHostFilters,
  redactHeaders,
  redactUrl,
  sanitizeBody,
  startEmbeddedHttpProxy,
  type HttpTraceManagerDeps
} from '../../../src/observe/network/http-trace/index.js'

function testRedactionPrecision(): void {
  // Domain objects named "session" stay readable while inner secrets & sessionId/sessionToken are redacted
  const payload = JSON.stringify({
    data: {
      session: {
        title: 'Box Breathing',
        durationSec: 300,
        steps: [{ phase: 'inhale', seconds: 4 }],
        sessionToken: 'tok-secret-999',
        sessionId: 'sid-secret-888'
      },
      auth: {
        provider: 'firebase',
        idToken: 'jwt-secret-777'
      }
    },
    result: {
      session: { id: 'breath-1', ok: true }
    }
  })
  const sanitized = sanitizeBody(Buffer.from(payload, 'utf8'), 'application/json', 4096)
  assert.ok(sanitized.preview)
  const parsed = JSON.parse(sanitized.preview) as {
    data: { session: Record<string, unknown>; auth: Record<string, unknown> }
    result: { session: Record<string, unknown> }
  }
  assert.equal(parsed.data.session.title, 'Box Breathing')
  assert.equal(parsed.data.session.durationSec, 300)
  assert.equal(parsed.data.session.sessionToken, '[REDACTED]')
  assert.equal(parsed.data.session.sessionId, '[REDACTED]')
  assert.equal(parsed.data.auth.provider, 'firebase')
  assert.equal(parsed.data.auth.idToken, '[REDACTED]')
  assert.equal(parsed.result.session.id, 'breath-1')
  assert.ok(!sanitized.preview.includes('tok-secret-999'))
  assert.ok(!sanitized.preview.includes('sid-secret-888'))
  assert.ok(!sanitized.preview.includes('jwt-secret-777'))

  // Scalar session credentials and credential arrays/wrapper objects are still redacted
  assert.equal(redactUrl('https://example.test/v1?session=abc123'), 'https://example.test/v1?session=[REDACTED]')
  const strictBody = sanitizeBody(
    Buffer.from(JSON.stringify({
      session: 'scalar-sess-secret',
      token: ['arr-secret-1'],
      password: ['hunter2'],
      apiKey: { value: 'wrapped-key-secret' }
    }), 'utf8'),
    'application/json',
    4096
  )
  assert.ok(strictBody.preview)
  const strictParsed = JSON.parse(strictBody.preview) as Record<string, unknown>
  assert.equal(strictParsed.session, '[REDACTED]')
  assert.equal(strictParsed.token, '[REDACTED]')
  assert.equal(strictParsed.password, '[REDACTED]')
  assert.equal(strictParsed.apiKey, '[REDACTED]')
  assert.ok(!strictBody.preview.includes('hunter2'))
  assert.ok(!strictBody.preview.includes('arr-secret-1'))
  assert.ok(!strictBody.preview.includes('wrapped-key-secret'))

  // Broad header redaction catches firebase-instance-id-token and custom auth/secret/key/cookie headers
  assert.equal(isSensitiveHeader('firebase-instance-id-token'), true)
  assert.equal(isSensitiveHeader('X-Firebase-AppCheck-Token'), true)
  assert.equal(isSensitiveHeader('x-custom-secret'), true)
  assert.equal(isSensitiveHeader('x-service-key'), true)
  assert.equal(isSensitiveHeader('x-user-auth'), true)
  assert.equal(isSensitiveHeader('set-cookie'), true)
  assert.equal(isSensitiveHeader('content-type'), false)
  assert.equal(isSensitiveHeader('keep-alive'), false)
  assert.equal(isSensitiveHeader('x-request-id'), false)

  const hdrs = redactHeaders({
    'firebase-instance-id-token': 'fb-inst-secret-123',
    'content-type': 'application/json',
    'x-request-id': 'req-42'
  })
  assert.equal(hdrs.headers['firebase-instance-id-token'], '[REDACTED]')
  assert.equal(hdrs.headers['content-type'], 'application/json')
  assert.equal(hdrs.headers['x-request-id'], 'req-42')
}

function testValidationAndHostFilters(): void {
  assert.throws(() => validateStartHttpTraceInput({ platform: 'android', restartApp: true }), /appId is required/)
  const validStart = validateStartHttpTraceInput({
    platform: 'android',
    appId: 'com.example.app',
    restartApp: true,
    includeHosts: ['*.cloudfunctions.net'],
    excludeHosts: ['Crashlytics.com']
  })
  assert.equal(validStart.restartApp, true)
  assert.deepEqual(validStart.includeHosts, ['cloudfunctions.net'])
  assert.deepEqual(validStart.excludeHosts, ['crashlytics.com'])

  assert.throws(() => validateGetHttpTraceInput({ sessionId: 's1', waitForMs: 30001 }), /INVALID_ARGUMENT/)
  assert.throws(() => validateGetHttpTraceInput({ sessionId: 's1', includeHosts: [''] }), /INVALID_ARGUMENT/)
  const validGet = validateGetHttpTraceInput({
    sessionId: 's1',
    waitForMs: 5000,
    eventId: 's1-evt-1',
    summaryOnly: true,
    excludeHosts: ['revenuecat.com']
  })
  assert.equal(validGet.waitForMs, 5000)
  assert.equal(validGet.eventId, 's1-evt-1')
  assert.equal(validGet.summaryOnly, true)
  assert.deepEqual(validGet.excludeHosts, ['revenuecat.com'])

  assert.equal(matchesHostFilters('https://firebase-settings.crashlytics.com/v1', undefined, ['crashlytics.com']), false)
  assert.equal(matchesHostFilters('https://us-central1-modula8.cloudfunctions.net/generateSession', ['cloudfunctions.net'], ['crashlytics.com']), true)
  assert.equal(matchesHostFilters('https://api.revenuecat.com/v1', ['cloudfunctions.net']), false)
}

async function testSessionFiltersSummaryAndWait(): Promise<void> {
  const session = new HttpTraceSession({
    sessionId: 'ergo-1',
    platform: 'android',
    deviceId: 'emulator-5554',
    attribution: 'device_proxy_unattributed',
    includeHeaders: true,
    includeBodies: true,
    excludeHosts: ['crashlytics.com'],
    maxHeaders: 32,
    maxBodyBytes: 4096,
    maxEvents: 50
  })

  // Excluded host dropped before ring buffer storage
  const dropped = session.record({
    method: 'GET',
    url: 'https://firebase-settings.crashlytics.com/cfg',
    statusCode: 200,
    startedAtMs: 1000,
    completedAtMs: 1050
  })
  assert.equal(dropped, null)
  assert.equal(session.query().eventCount, 0)

  const kept = session.record({
    method: 'POST',
    url: 'https://us-central1-app.cloudfunctions.net/generateSession',
    statusCode: 200,
    startedAtMs: 2000,
    completedAtMs: 2500,
    requestHeaders: { 'content-type': 'application/json' },
    responseHeaders: { 'content-type': 'application/json' },
    requestBody: Buffer.from('{"minutes":5}'),
    responseBody: Buffer.from('{"session":{"title":"Calm"}}')
  })
  assert.ok(kept)

  // summaryOnly omits headers/bodies but keeps byte lengths
  const summary = session.query({ summaryOnly: true })
  assert.equal(summary.events.length, 1)
  assert.equal(summary.events[0].requestHeaders, null)
  assert.equal(summary.events[0].responseBody, null)
  assert.equal(summary.events[0].requestBodyByteLength, 13)
  assert.equal(summary.events[0].responseBodyByteLength, 28)

  // eventId returns full captured headers/bodies even if summaryOnly is true
  const detail = session.query({ eventId: kept.id, summaryOnly: true })
  assert.equal(detail.events.length, 1)
  assert.equal(detail.events[0].responseBody?.preview, '{"session":{"title":"Calm"}}')
  assert.equal(detail.events[0].requestHeaders?.['content-type'], 'application/json')
}

async function testManagerWarningsHintsWaitAndIosProxyLookup(): Promise<void> {
  let proxyVal = 'null'
  let capturedSession: HttpTraceSession | null = null
  const deps: HttpTraceManagerDeps = {
    async resolveDevice(platform, deviceId) {
      return { id: deviceId ?? (platform === 'android' ? 'emulator-5554' : 'SIM-UDID-1'), platform, simulator: platform === 'ios' }
    },
    getAdbExecutable: () => 'adb',
    getXcrunExecutable: () => 'xcrun',
    execAdb(args) {
      if (args[1] === 'settings' && args[2] === 'get') return proxyVal
      if (args[1] === 'settings' && args[2] === 'put') proxyVal = args[5] ?? 'null'
      return ''
    },
    execSimctl: () => '',
    resolveAndroidAppPids: () => new Set([12345]),
    hasOpenssl: () => true,
    spawnStream() { throw new Error('unused') },
    async startProxy(session) {
      capturedSession = session
      return startEmbeddedHttpProxy({ session, caMode: 'ephemeral', listenTcp: false })
    }
  }

  const mgr = new HttpTraceManager(deps)

  // Android proxy with already-running appId and restartApp=false emits warning
  const startAnd = await mgr.start(validateStartHttpTraceInput({
    platform: 'android',
    appId: 'com.example.app',
    sessionId: 'and-warn'
  }))
  assert.equal(startAnd.success, true)
  assert.ok(startAnd.warnings?.some((w) => w.includes('already running')))

  // Zero events on Android proxy emits NO_EVENTS_CHECK_APP_RESTART hint
  const zeroSnap = mgr.get(validateGetHttpTraceInput({ sessionId: 'and-warn' }))
  assert.equal(zeroSnap.event_count, 0)
  assert.equal(zeroSnap.diagnostic_hint?.code, 'NO_EVENTS_CHECK_APP_RESTART')

  // waitForMs wakes up immediately when a matching event arrives
  setTimeout(() => {
    capturedSession?.record({
      method: 'POST',
      url: 'https://us-central1-app.cloudfunctions.net/generateSession',
      statusCode: 200,
      startedAtMs: Date.now(),
      completedAtMs: Date.now() + 20
    })
  }, 40)
  const waited = await mgr.getAsync(validateGetHttpTraceInput({
    sessionId: 'and-warn',
    urlContains: 'generateSession',
    waitForMs: 3000
  }))
  assert.equal(waited.events.length, 1)
  assert.ok((waited.waited_ms ?? 9999) < 1500)
  await mgr.stop('and-warn')

  // Stopped trace queried with waitForMs > 0 still returns waited_ms: 0 immediately
  const stoppedWait = await mgr.getAsync(validateGetHttpTraceInput({ sessionId: 'and-warn', waitForMs: 5000 }))
  assert.equal(stoppedWait.status, 'stopped')
  assert.equal(stoppedWait.waited_ms, 0)

  // iOS active proxy port lookup for start_app / restart_app auto-wiring
  assert.equal(mgr.getActiveProxyPort('ios', 'SIM-UDID-1'), null)
  const startIos = await mgr.start(validateStartHttpTraceInput({ platform: 'ios', sessionId: 'ios-auto' }))
  assert.equal(startIos.success, true)
  assert.equal(mgr.getActiveProxyPort('ios', 'SIM-UDID-1'), 8888)
  assert.equal(mgr.getActiveProxyPort('ios', 'booted'), 8888)
  assert.equal(mgr.getActiveProxyPort('ios', 'OTHER-UDID'), null)
  await mgr.stop('ios-auto')
  assert.equal(mgr.getActiveProxyPort('ios', 'SIM-UDID-1'), null)
}

testRedactionPrecision()
testValidationAndHostFilters()
await testSessionFiltersSummaryAndWait()
await testManagerWarningsHintsWaitAndIosProxyLookup()
console.log('http-trace-ergonomics unit tests passed')
