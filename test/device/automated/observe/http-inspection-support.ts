import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes, X509Certificate } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { duplexPair, type Duplex } from 'node:stream'
import tls from 'node:tls'

export type HttpAttributionMode =
  | 'device_proxy_unattributed'
  | 'app_scoped_proxy'
  | 'app_instrumentation'

export interface CaptureActionRef {
  sessionId: string
  actionId: string
}

export interface ActionAssociationMetadata {
  sessionId: string
  actionId: string
  association: 'during_action_window'
  event_time_comparable: false
  causality_note: 'Temporal association does not prove causal ownership.'
}

export interface BoundedBodyRecord {
  preview: string | null
  byteLength: number
  truncated: boolean
  omittedReason: 'binary_content_type' | null
}

export interface CapturedHttpEvent {
  id: string
  sessionId: string
  platform: 'android' | 'ios'
  deviceId: string
  attribution: HttpAttributionMode
  appId: string | null
  pid: number | null
  method: string
  url: string
  statusCode: number | null
  status: 'success' | 'failure'
  networkError: string | null
  errorDetail: string | null
  startedAtMs: number
  completedAtMs: number
  durationMs: number
  requestHeaders: Record<string, string> | null
  responseHeaders: Record<string, string> | null
  headersTruncated: boolean
  requestBody: BoundedBodyRecord | null
  responseBody: BoundedBodyRecord | null
  actionAssociation: ActionAssociationMetadata | null
}

export interface HttpCaptureOptions {
  sessionId: string
  platform: 'android' | 'ios'
  deviceId: string
  attribution: HttpAttributionMode
  appId?: string | null
  includeHeaders?: boolean
  includeBodies?: boolean
  maxHeaders?: number
  maxBodyBytes?: number
  maxEvents?: number
}

export interface RawHttpEventInput {
  method: string
  url: string
  statusCode: number | null
  networkError?: string | null
  errorDetail?: string | null
  startedAtMs: number
  completedAtMs: number
  appId?: string | null
  pid?: number | null
  requestHeaders?: Record<string, string | string[] | undefined>
  responseHeaders?: Record<string, string | string[] | undefined>
  requestBody?: Buffer | null
  responseBody?: Buffer | null
}

const SENSITIVE_QUERY_KEYS = new Set([
  'token', 'access_token', 'refresh_token', 'id_token', 'api_key', 'apikey',
  'key', 'secret', 'client_secret', 'password', 'passwd', 'pwd', 'code',
  'sig', 'signature', 'auth', 'authorization', 'session', 'session_id'
])

const SENSITIVE_HEADER_KEYS = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie',
  'x-api-key', 'x-auth-token', 'x-access-token', 'api-key'
])

const SENSITIVE_JSON_KEY_RE = /^(?:token|access_token|refresh_token|id_token|api_?key|secret|client_secret|password|passwd|authorization|cookie|session(?:_id)?)$/i
const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g
const BINARY_CONTENT_RE = /^(?:application\/(?:octet-stream|pdf|zip|gzip|x-gzip|protobuf|x-protobuf|grpc)|image\/|audio\/|video\/|font\/)/i

export function redactInlineSecrets(text: string): string {
  return text
    .replace(BEARER_RE, '$1 [REDACTED]')
    .replace(JWT_RE, '[REDACTED]')
}

export function redactUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const hadCredentials = parsed.username !== '' || parsed.password !== ''
    parsed.username = ''
    parsed.password = ''
    const redactedParams: string[] = []
    for (const [key, value] of parsed.searchParams.entries()) {
      const safeVal = SENSITIVE_QUERY_KEYS.has(key.toLowerCase())
        ? '[REDACTED]'
        : encodeURIComponent(redactInlineSecrets(value))
      redactedParams.push(`${encodeURIComponent(key)}=${safeVal}`)
    }
    parsed.search = ''
    const base = parsed.toString()
    const withCreds = hadCredentials ? base.replace(/^([a-z]+:\/\/)/i, '$1[REDACTED]@') : base
    return redactedParams.length > 0 ? `${withCreds}?${redactedParams.join('&')}` : withCreds
  } catch {
    return redactInlineSecrets(rawUrl).replace(/([?&](?:token|access_token|api_?key|key|secret|password|code|sig|auth)=)[^&#\s]*/gi, '$1[REDACTED]')
  }
}

export function redactHeaders(
  headers: Record<string, string | string[] | undefined> | undefined,
  maxHeaders = 32
): { headers: Record<string, string>; truncated: boolean } {
  const out: Record<string, string> = {}
  if (!headers) return { headers: out, truncated: false }
  const entries = Object.entries(headers).filter(([, v]) => v !== undefined)
  const truncated = entries.length > maxHeaders
  for (const [rawKey, rawVal] of entries.slice(0, maxHeaders)) {
    const key = rawKey.toLowerCase()
    const joined = Array.isArray(rawVal) ? rawVal.join(', ') : String(rawVal)
    out[key] = SENSITIVE_HEADER_KEYS.has(key) ? '[REDACTED]' : redactInlineSecrets(joined)
  }
  return { headers: out, truncated }
}

function redactJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactJsonValue)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_JSON_KEY_RE.test(k) ? '[REDACTED]' : redactJsonValue(v)
    }
    return out
  }
  if (typeof value === 'string') return redactInlineSecrets(value)
  return value
}

export function sanitizeBody(
  body: Buffer | null | undefined,
  contentType: string | undefined,
  maxBodyBytes = 4096
): BoundedBodyRecord | null {
  if (!body || body.byteLength === 0) {
    return { preview: '', byteLength: 0, truncated: false, omittedReason: null }
  }
  const cleanType = (contentType ?? '').split(';')[0].trim()
  const hasNullByte = body.subarray(0, Math.min(body.byteLength, 512)).includes(0)
  if (BINARY_CONTENT_RE.test(cleanType) || hasNullByte) {
    return {
      preview: null,
      byteLength: body.byteLength,
      truncated: false,
      omittedReason: 'binary_content_type'
    }
  }
  // Decode slightly more than maxBodyBytes so JSON structures or trailing tokens inside the window redact cleanly
  const sliceWindow = Math.min(body.byteLength, maxBodyBytes * 2)
  let text = body.subarray(0, sliceWindow).toString('utf8')
  if (body.byteLength <= maxBodyBytes * 2) {
    const trimmed = text.trim()
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        text = JSON.stringify(redactJsonValue(JSON.parse(trimmed)))
      } catch {
        text = redactInlineSecrets(text)
      }
    } else {
      text = redactInlineSecrets(text)
    }
  } else {
    text = redactInlineSecrets(text)
  }
  // Also redact key/value pairs in partially truncated JSON or form bodies
  text = text
    .replace(/("(?:token|access_token|refresh_token|id_token|api_?key|secret|client_secret|password|authorization|cookie|session(?:_id)?)"\s*:\s*)"[^"]*"/gi, '$1"[REDACTED]"')
    .replace(/\b((?:token|access_token|api_?key|secret|password)=)[^&\s]+/gi, '$1[REDACTED]')

  const encoded = Buffer.from(text, 'utf8')
  const truncated = body.byteLength > maxBodyBytes || encoded.byteLength > maxBodyBytes
  const preview = encoded.byteLength > maxBodyBytes
    ? encoded.subarray(0, maxBodyBytes).toString('utf8')
    : text
  return {
    preview,
    byteLength: body.byteLength,
    truncated,
    omittedReason: null
  }
}

interface ActionWindow {
  ref: CaptureActionRef
  startedAtMs: number
  endedAtMs: number | null
}

export class HttpCaptureSession {
  readonly sessionId: string
  readonly platform: 'android' | 'ios'
  readonly deviceId: string
  readonly attribution: HttpAttributionMode
  readonly appId: string | null
  readonly includeHeaders: boolean
  readonly includeBodies: boolean
  readonly maxHeaders: number
  readonly maxBodyBytes: number
  readonly maxEvents: number
  private readonly events: CapturedHttpEvent[] = []
  private readonly actionWindows: ActionWindow[] = []
  private sequence = 0
  private dropped = 0

  constructor(options: HttpCaptureOptions) {
    this.sessionId = options.sessionId
    this.platform = options.platform
    this.deviceId = options.deviceId
    this.attribution = options.attribution
    this.appId = options.appId ?? null
    this.includeHeaders = options.includeHeaders ?? false
    this.includeBodies = options.includeBodies ?? false
    this.maxHeaders = options.maxHeaders ?? 32
    this.maxBodyBytes = options.maxBodyBytes ?? 4096
    this.maxEvents = options.maxEvents ?? 200
  }

  beginActionWindow(ref: CaptureActionRef, startedAtMs = Date.now()): void {
    this.actionWindows.push({ ref, startedAtMs, endedAtMs: null })
  }

  endActionWindow(actionId: string, endedAtMs = Date.now()): void {
    for (let i = this.actionWindows.length - 1; i >= 0; i -= 1) {
      if (this.actionWindows[i].ref.actionId === actionId && this.actionWindows[i].endedAtMs === null) {
        this.actionWindows[i].endedAtMs = endedAtMs
        break
      }
    }
  }

  associateActionWindow(ref: CaptureActionRef, startedAtMs: number, endedAtMs: number): void {
    this.actionWindows.push({ ref, startedAtMs, endedAtMs })
    for (const evt of this.events) {
      if (evt.actionAssociation === null && evt.completedAtMs >= startedAtMs && evt.startedAtMs <= endedAtMs) {
        evt.actionAssociation = {
          sessionId: ref.sessionId,
          actionId: ref.actionId,
          association: 'during_action_window',
          event_time_comparable: false,
          causality_note: 'Temporal association does not prove causal ownership.'
        }
      }
    }
  }

  private matchAction(startedAtMs: number, completedAtMs: number): ActionAssociationMetadata | null {
    for (let i = this.actionWindows.length - 1; i >= 0; i -= 1) {
      const win = this.actionWindows[i]
      const end = win.endedAtMs ?? Infinity
      if (completedAtMs >= win.startedAtMs && startedAtMs <= end) {
        return {
          sessionId: win.ref.sessionId,
          actionId: win.ref.actionId,
          association: 'during_action_window',
          event_time_comparable: false,
          causality_note: 'Temporal association does not prove causal ownership.'
        }
      }
    }
    return null
  }

  record(input: RawHttpEventInput): CapturedHttpEvent {
    const reqHeaderResult = this.includeHeaders
      ? redactHeaders(input.requestHeaders, this.maxHeaders)
      : null
    const resHeaderResult = this.includeHeaders
      ? redactHeaders(input.responseHeaders, this.maxHeaders)
      : null
    const reqContentType = readHeader(input.requestHeaders, 'content-type')
    const resContentType = readHeader(input.responseHeaders, 'content-type')
    const statusCode = input.statusCode
    const networkError = input.networkError ?? null
    const isSuccess = networkError === null && statusCode !== null && statusCode >= 200 && statusCode < 400

    const event: CapturedHttpEvent = {
      id: `${this.sessionId}-evt-${++this.sequence}`,
      sessionId: this.sessionId,
      platform: this.platform,
      deviceId: this.deviceId,
      attribution: this.attribution,
      appId: input.appId ?? this.appId,
      pid: input.pid ?? null,
      method: input.method.toUpperCase(),
      url: redactUrl(input.url),
      statusCode,
      status: isSuccess ? 'success' : 'failure',
      networkError,
      errorDetail: input.errorDetail ? redactInlineSecrets(input.errorDetail).slice(0, 256) : null,
      startedAtMs: input.startedAtMs,
      completedAtMs: input.completedAtMs,
      durationMs: Math.max(0, input.completedAtMs - input.startedAtMs),
      requestHeaders: reqHeaderResult ? reqHeaderResult.headers : null,
      responseHeaders: resHeaderResult ? resHeaderResult.headers : null,
      headersTruncated: Boolean(reqHeaderResult?.truncated || resHeaderResult?.truncated),
      requestBody: this.includeBodies ? sanitizeBody(input.requestBody, reqContentType, this.maxBodyBytes) : null,
      responseBody: this.includeBodies ? sanitizeBody(input.responseBody, resContentType, this.maxBodyBytes) : null,
      actionAssociation: this.matchAction(input.startedAtMs, input.completedAtMs)
    }

    if (this.events.length >= this.maxEvents) {
      this.events.shift()
      this.dropped += 1
    }
    this.events.push(event)
    return event
  }

  snapshot(): {
    sessionId: string
    platform: 'android' | 'ios'
    deviceId: string
    attribution: HttpAttributionMode
    droppedEvents: number
    maxEvents: number
    events: CapturedHttpEvent[]
  } {
    return {
      sessionId: this.sessionId,
      platform: this.platform,
      deviceId: this.deviceId,
      attribution: this.attribution,
      droppedEvents: this.dropped,
      maxEvents: this.maxEvents,
      events: [...this.events]
    }
  }
}

export class HttpCaptureSessionRegistry {
  private readonly sessions = new Map<string, HttpCaptureSession>()

  create(options: HttpCaptureOptions): HttpCaptureSession {
    if (this.sessions.has(options.sessionId)) {
      throw new Error(`DUPLICATE_SESSION: ${options.sessionId}`)
    }
    for (const existing of this.sessions.values()) {
      if (existing.platform === options.platform && existing.deviceId === options.deviceId &&
        existing.attribution !== 'app_instrumentation' && options.attribution !== 'app_instrumentation') {
        throw new Error(`DEVICE_PROXY_CONFLICT: active proxy session ${existing.sessionId} already owns ${options.platform}:${options.deviceId}`)
      }
    }
    const session = new HttpCaptureSession(options)
    this.sessions.set(options.sessionId, session)
    return session
  }

  get(sessionId: string): HttpCaptureSession | undefined {
    return this.sessions.get(sessionId)
  }

  remove(sessionId: string): void {
    this.sessions.delete(sessionId)
  }
}

function readHeader(headers: Record<string, string | string[] | undefined> | undefined, lowerName: string): string | undefined {
  if (!headers) return undefined
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lowerName && v !== undefined) {
      return Array.isArray(v) ? v[0] : v
    }
  }
  return undefined
}

export const INSTRUMENTATION_PREFIX = 'MCP_HTTP_INSTRUMENTATION '

export function parseDebugInstrumentationLine(line: string, session: HttpCaptureSession): CapturedHttpEvent | null {
  const idx = line.indexOf(INSTRUMENTATION_PREFIX)
  if (idx === -1) return null
  const jsonSlice = line.slice(idx + INSTRUMENTATION_PREFIX.length).trim()
  try {
    const parsed = JSON.parse(jsonSlice) as {
      method?: string
      url?: string
      statusCode?: number | null
      networkError?: string | null
      errorDetail?: string | null
      startedAtMs?: number
      completedAtMs?: number
      durationMs?: number
      appId?: string | null
      pid?: number | null
      requestHeaders?: Record<string, string>
      responseHeaders?: Record<string, string>
      requestBodyBase64?: string | null
      responseBodyBase64?: string | null
      requestBody?: string | null
      responseBody?: string | null
    }
    if (!parsed.method || !parsed.url) return null
    const completed = typeof parsed.completedAtMs === 'number' ? parsed.completedAtMs : Date.now()
    const started = typeof parsed.startedAtMs === 'number'
      ? parsed.startedAtMs
      : completed - (typeof parsed.durationMs === 'number' ? parsed.durationMs : 0)
    const reqBuf = parsed.requestBodyBase64
      ? Buffer.from(parsed.requestBodyBase64, 'base64')
      : typeof parsed.requestBody === 'string' ? Buffer.from(parsed.requestBody, 'utf8') : null
    const resBuf = parsed.responseBodyBase64
      ? Buffer.from(parsed.responseBodyBase64, 'base64')
      : typeof parsed.responseBody === 'string' ? Buffer.from(parsed.responseBody, 'utf8') : null
    return session.record({
      method: parsed.method,
      url: parsed.url,
      statusCode: parsed.statusCode ?? null,
      networkError: parsed.networkError ?? null,
      errorDetail: parsed.errorDetail ?? null,
      startedAtMs: started,
      completedAtMs: completed,
      appId: parsed.appId ?? null,
      pid: parsed.pid ?? null,
      requestHeaders: parsed.requestHeaders,
      responseHeaders: parsed.responseHeaders,
      requestBody: reqBuf,
      responseBody: resBuf
    })
  } catch {
    return null
  }
}

// ─── Ephemeral OpenSSL PKI (15-minute validity, shredded on teardown) ─────────

function resolveOpenssl(): string {
  if (existsSync('/opt/homebrew/bin/openssl')) return '/opt/homebrew/bin/openssl'
  return 'openssl'
}

function asn1GeneralizedUtcTime(date: Date): string {
  // YYMMDDHHMMSSZ format expected by `openssl ca -startdate / -enddate` across OpenSSL & LibreSSL
  const iso = date.toISOString() // YYYY-MM-DDTHH:MM:SS.sssZ
  return `${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`
}

export function computeSpkiSha256Base64(certPem: string): string {
  const x509 = new X509Certificate(certPem)
  const spkiDer = x509.publicKey.export({ type: 'spki', format: 'der' })
  return createHash('sha256').update(spkiDer).digest('base64')
}

export interface IssuedCert {
  keyPem: string
  certPem: string
  spkiSha256Base64: string
  certSha256Hex: string
}

export interface EphemeralCa {
  readonly directory: string
  readonly certPem: string
  readonly certPath: string
  readonly spkiSha256Base64: string
  readonly certSha256Hex: string
  readonly validFromIso: string
  readonly validUntilIso: string
  issueLeafCert(hosts: string[]): IssuedCert
  isDestroyed(): boolean
  destroy(): void
}

export function createEphemeralCa(commonName: string, validityMinutes = 15): EphemeralCa {
  const openssl = resolveOpenssl()
  const directory = mkdtempSync(path.join(tmpdir(), 'mcp-http-ca-'))
  const certsDir = path.join(directory, 'newcerts')
  mkdirSync(certsDir)
  writeFileSync(path.join(directory, 'index.txt'), '')
  writeFileSync(path.join(directory, 'index.txt.attr'), 'unique_subject = no\n')
  writeFileSync(path.join(directory, 'serial'), '1000\n')

  const now = Date.now()
  const validFrom = new Date(now - 5 * 60 * 1000)
  const validUntil = new Date(now + validityMinutes * 60 * 1000)
  const startDate = asn1GeneralizedUtcTime(validFrom)
  const endDate = asn1GeneralizedUtcTime(validUntil)

  const caKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 })
  let caKeyPem = caKeyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const caKeyPath = path.join(directory, 'ca.key.pem')
  const caCsrPath = path.join(directory, 'ca.csr.pem')
  const certPath = path.join(directory, 'ca.cert.pem')
  writeFileSync(caKeyPath, caKeyPem, { mode: 0o600 })

  const baseCnf = [
    '[ ca ]',
    'default_ca = CA_default',
    '[ CA_default ]',
    `dir = ${directory}`,
    `database = ${path.join(directory, 'index.txt')}`,
    `new_certs_dir = ${certsDir}`,
    `certificate = ${certPath}`,
    `serial = ${path.join(directory, 'serial')}`,
    `private_key = ${caKeyPath}`,
    'default_md = sha256',
    'policy = policy_any',
    'copy_extensions = copy',
    '[ policy_any ]',
    'commonName = supplied',
    '[ req ]',
    'distinguished_name = req_dn',
    'prompt = no',
    '[ req_dn ]',
    `CN = ${commonName}`,
    '[ v3_ca ]',
    'subjectKeyIdentifier = hash',
    'authorityKeyIdentifier = keyid:always,issuer',
    'basicConstraints = critical, CA:true',
    'keyUsage = critical, digitalSignature, cRLSign, keyCertSign'
  ].join('\n')
  const cnfPath = path.join(directory, 'ca.cnf')
  writeFileSync(cnfPath, baseCnf)

  execFileSync(openssl, ['req', '-new', '-key', caKeyPath, '-subj', `/CN=${commonName}`, '-out', caCsrPath], {
    timeout: 15_000,
    stdio: 'pipe'
  })
  execFileSync(openssl, [
    'ca', '-batch', '-config', cnfPath, '-selfsign', '-extensions', 'v3_ca',
    '-startdate', startDate, '-enddate', endDate, '-notext', '-in', caCsrPath, '-out', certPath
  ], { timeout: 15_000, stdio: 'pipe' })

  const certPem = readFileSync(certPath, 'utf8')
  const spkiSha256Base64 = computeSpkiSha256Base64(certPem)
  const certSha256Hex = createHash('sha256').update(new X509Certificate(certPem).raw).digest('hex')
  const leafCache = new Map<string, IssuedCert>()
  let leafCounter = 0
  let destroyed = false

  function issueLeafCert(hosts: string[]): IssuedCert {
    if (destroyed) throw new Error('CA_DESTROYED')
    const unique = [...new Set(hosts.map(h => h.trim()).filter(Boolean))].sort()
    const cacheKey = unique.join(',')
    const cached = leafCache.get(cacheKey)
    if (cached) return cached

    const sanParts = unique.map(h => (net.isIP(h) ? `IP:${h}` : `DNS:${h}`))
    const leafId = ++leafCounter
    const leafKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const leafKeyPem = leafKeyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const leafKeyPath = path.join(directory, `leaf-${leafId}.key.pem`)
    const leafCsrPath = path.join(directory, `leaf-${leafId}.csr.pem`)
    const leafCertPath = path.join(directory, `leaf-${leafId}.cert.pem`)
    const leafExtPath = path.join(directory, `leaf-${leafId}.ext.cnf`)
    writeFileSync(leafKeyPath, leafKeyPem, { mode: 0o600 })
    writeFileSync(leafExtPath, [
      baseCnf,
      '[ v3_leaf ]',
      'basicConstraints = critical, CA:false',
      'keyUsage = critical, digitalSignature, keyEncipherment',
      'extendedKeyUsage = serverAuth',
      'subjectKeyIdentifier = hash',
      'authorityKeyIdentifier = keyid,issuer',
      `subjectAltName = ${sanParts.join(', ')}`
    ].join('\n'))

    const cn = unique[0] ?? 'localhost'
    execFileSync(openssl, ['req', '-new', '-key', leafKeyPath, '-subj', `/CN=${cn}`, '-out', leafCsrPath], {
      timeout: 15_000,
      stdio: 'pipe'
    })
    execFileSync(openssl, [
      'ca', '-batch', '-config', leafExtPath, '-extensions', 'v3_leaf',
      '-startdate', startDate, '-enddate', endDate, '-notext', '-in', leafCsrPath, '-out', leafCertPath
    ], { timeout: 15_000, stdio: 'pipe' })

    const leafCertPem = readFileSync(leafCertPath, 'utf8')
    rmSync(leafKeyPath, { force: true })
    const issued: IssuedCert = {
      keyPem: leafKeyPem,
      certPem: leafCertPem,
      spkiSha256Base64: computeSpkiSha256Base64(leafCertPem),
      certSha256Hex: createHash('sha256').update(new X509Certificate(leafCertPem).raw).digest('hex')
    }
    leafCache.set(cacheKey, issued)
    return issued
  }

  function destroy(): void {
    if (destroyed) return
    destroyed = true
    caKeyPem = ''
    leafCache.clear()
    try {
      if (existsSync(caKeyPath)) {
        writeFileSync(caKeyPath, randomBytes(2048))
      }
    } catch {
      // ignore overwrite failure before rmSync
    }
    rmSync(directory, { recursive: true, force: true })
  }

  return {
    directory,
    certPem,
    certPath,
    spkiSha256Base64,
    certSha256Hex,
    validFromIso: validFrom.toISOString(),
    validUntilIso: validUntil.toISOString(),
    issueLeafCert,
    isDestroyed: () => destroyed,
    destroy
  }
}

// ─── Controlled Local HTTPS Origin ────────────────────────────────────────────

function decorateDuplexAsSocket(stream: Duplex): net.Socket {
  return Object.assign(stream, {
    setTimeout: () => stream,
    setNoDelay: () => stream,
    setKeepAlive: () => stream,
    ref: () => stream,
    unref: () => stream,
    remoteAddress: '127.0.0.1',
    remotePort: 0
  }) as unknown as net.Socket
}

export interface ControlledHttpsOrigin {
  readonly port: number
  readonly ca: EphemeralCa
  readonly leaf: IssuedCert
  connectInMemory(): net.Socket
  getHitCounts(): Record<string, number>
  close(): Promise<void>
}

export async function startControlledHttpsOrigin(options: { listenTcp?: boolean } = {}): Promise<ControlledHttpsOrigin> {
  const listenTcp = options.listenTcp ?? true
  const ca = createEphemeralCa('MCP Controlled Origin Root CA', 15)
  const leaf = ca.issueLeafCert(['localhost', 'origin.mobiledebug.test', '127.0.0.1.nip.io', '127.0.0.1', '10.0.2.2'])
  const hitCounts: Record<string, number> = {}
  const sockets = new Set<net.Socket>()

  const server = https.createServer(
    { key: leaf.keyPem, cert: `${leaf.certPem}\n${ca.certPem}` },
    (req, res) => {
      const parsed = new URL(req.url ?? '/', 'https://origin.mobiledebug.test')
      const key = `${req.method ?? 'GET'} ${parsed.pathname}`
      hitCounts[key] = (hitCounts[key] ?? 0) + 1

      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const reqBody = Buffer.concat(chunks)
        if (parsed.pathname === '/api/v1/orders' && req.method === 'POST') {
          setTimeout(() => {
            const payload = JSON.stringify({
              orderId: Number(parsed.searchParams.get('orderId') ?? 42),
              access_token: 'origin-secret-access-token-999',
              status: 'confirmed',
              receivedBytes: reqBody.byteLength
            })
            res.writeHead(201, {
              'Content-Type': 'application/json; charset=utf-8',
              'Set-Cookie': 'session=origin-secret-cookie-abc; HttpOnly; Secure',
              'X-Fixture-Origin': 'controlled-https'
            })
            res.end(payload)
          }, 45)
          return
        }
        if (parsed.pathname === '/api/v1/binary') {
          const bin = Buffer.alloc(64)
          bin[0] = 0x89
          bin[1] = 0x50
          bin[2] = 0x00
          bin[3] = 0xff
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
          res.end(bin)
          return
        }
        if (parsed.pathname === '/api/v1/large') {
          const large = `Bearer secret-head-token\n${'A'.repeat(10_240)}\nBearer secret-tail-token`
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end(large)
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, path: parsed.pathname }))
      })
    }
  )

  server.on('connection', (sock) => {
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
  })

  const port = listenTcp
    ? await new Promise<number>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address()
          if (!addr || typeof addr === 'string') reject(new Error('Failed to bind origin port'))
          else resolve(addr.port)
        })
      })
    : 8443

  function connectInMemory(): net.Socket {
    const [clientSide, serverSide] = duplexPair()
    clientSide.on('close', () => serverSide.destroy())
    serverSide.on('close', () => clientSide.destroy())
    const clientSock = decorateDuplexAsSocket(clientSide)
    const serverSock = decorateDuplexAsSocket(serverSide)
    server.emit('connection', serverSock)
    return clientSock
  }

  return {
    port,
    ca,
    leaf,
    connectInMemory,
    getHitCounts: () => ({ ...hitCounts }),
    async close() {
      for (const s of sockets) s.destroy()
      if (listenTcp) {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
      ca.destroy()
    }
  }
}

// ─── Embedded HTTPS CONNECT MITM Proxy ────────────────────────────────────────

export interface EmbeddedHttpsProxy {
  readonly port: number
  readonly ca: EphemeralCa
  readonly session: HttpCaptureSession
  connectInMemory(): net.Socket
  close(): Promise<void>
}

interface TunnelContext {
  targetHost: string
  targetPort: number
}

export async function startEmbeddedHttpsProxy(options: {
  session: HttpCaptureSession
  upstreamCaPem?: string
  hostOverrides?: Record<string, string>
  listenTcp?: boolean
  inMemoryOriginConnect?: () => net.Socket
}): Promise<EmbeddedHttpsProxy> {
  const { session, upstreamCaPem, inMemoryOriginConnect } = options
  const listenTcp = options.listenTcp ?? true
  const hostOverrides: Record<string, string> = {
    '10.0.2.2': '127.0.0.1',
    'origin.mobiledebug.test': '127.0.0.1',
    ...(options.hostOverrides ?? {})
  }
  const ca = createEphemeralCa(`MCP Proxy Root CA ${session.sessionId}`, 15)
  const sockets = new Set<net.Socket>()
  const tunnelContexts = new WeakMap<net.Socket, TunnelContext>()

  function forwardHttpOrHttps(req: http.IncomingMessage, res: http.ServerResponse, isTls: boolean): void {
    const startedAtMs = Date.now()
    const ctx = tunnelContexts.get(req.socket)
    const rawHostHeader = req.headers.host ?? (ctx ? `${ctx.targetHost}:${ctx.targetPort}` : 'localhost')
    const fullUrl = req.url?.startsWith('http://') || req.url?.startsWith('https://')
      ? req.url
      : `${isTls ? 'https' : 'http'}://${rawHostHeader}${req.url ?? '/'}`

    let parsedUrl: URL
    try {
      parsedUrl = new URL(fullUrl)
    } catch {
      res.writeHead(400)
      res.end('Bad URL')
      return
    }

    const reqChunks: Buffer[] = []
    req.on('data', (c: Buffer) => reqChunks.push(c))
    req.on('end', () => {
      const reqBody = Buffer.concat(reqChunks)
      const logicalHost = parsedUrl.hostname
      const connectHost = hostOverrides[logicalHost] ?? logicalHost
      const connectPort = parsedUrl.port ? Number(parsedUrl.port) : (parsedUrl.protocol === 'https:' ? 443 : 80)

      const forwardHeaders: http.OutgoingHttpHeaders = { ...req.headers }
      delete forwardHeaders['proxy-connection']
      delete forwardHeaders['proxy-authorization']

      const transport = parsedUrl.protocol === 'https:' ? https : http
      const customCreateConnection = inMemoryOriginConnect
        ? () => {
            const rawSock = inMemoryOriginConnect()
            return parsedUrl.protocol === 'https:'
              ? tls.connect({
                  socket: rawSock,
                  servername: net.isIP(logicalHost) ? undefined : logicalHost,
                  ca: upstreamCaPem ? [upstreamCaPem] : undefined
                })
              : rawSock
          }
        : undefined
      const upstreamReq = transport.request(
        {
          host: connectHost,
          port: connectPort,
          servername: net.isIP(logicalHost) ? undefined : logicalHost,
          method: req.method ?? 'GET',
          path: `${parsedUrl.pathname}${parsedUrl.search}`,
          headers: forwardHeaders,
          ca: upstreamCaPem ? [upstreamCaPem] : undefined,
          ...(customCreateConnection ? { createConnection: customCreateConnection } : {})
        },
        (upstreamRes) => {
          const resChunks: Buffer[] = []
          upstreamRes.on('data', (c: Buffer) => resChunks.push(c))
          upstreamRes.on('end', () => {
            const resBody = Buffer.concat(resChunks)
            const completedAtMs = Date.now()
            session.record({
              method: req.method ?? 'GET',
              url: fullUrl,
              statusCode: upstreamRes.statusCode ?? 502,
              startedAtMs,
              completedAtMs,
              requestHeaders: req.headers,
              responseHeaders: upstreamRes.headers,
              requestBody: reqBody,
              responseBody: resBody
            })
            res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
            res.end(resBody)
          })
        }
      )

      upstreamReq.on('error', (err) => {
        const completedAtMs = Date.now()
        session.record({
          method: req.method ?? 'GET',
          url: fullUrl,
          statusCode: null,
          networkError: 'upstream_connection_error',
          errorDetail: err.message,
          startedAtMs,
          completedAtMs,
          requestHeaders: req.headers,
          requestBody: reqBody
        })
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' })
        res.end('Upstream connection error')
      })

      if (reqBody.byteLength > 0) upstreamReq.write(reqBody)
      upstreamReq.end()
    })
  }

  const decryptedHttpsServer = http.createServer((req, res) => forwardHttpOrHttps(req, res, true))
  const proxyServer = http.createServer((req, res) => forwardHttpOrHttps(req, res, false))

  proxyServer.on('connection', (sock) => {
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
  })

  proxyServer.on('connect', (req, clientSocket, head) => {
    const startedAtMs = Date.now()
    const [rawHost, rawPort] = (req.url ?? '').split(':')
    const targetHost = rawHost || 'localhost'
    const targetPort = rawPort ? Number(rawPort) : 443
    const sanHosts = new Set<string>([targetHost])
    if (targetHost === '10.0.2.2' || targetHost === '127.0.0.1' || targetHost === 'origin.mobiledebug.test' || targetHost === 'localhost') {
      sanHosts.add('10.0.2.2')
      sanHosts.add('127.0.0.1')
      sanHosts.add('origin.mobiledebug.test')
      sanHosts.add('localhost')
    }

    let leaf: IssuedCert
    try {
      leaf = ca.issueLeafCert([...sanHosts])
    } catch (err) {
      clientSocket.end('HTTP/1.1 500 Internal Server Error\r\n\r\n')
      session.record({
        method: 'CONNECT',
        url: `https://${targetHost}:${targetPort}`,
        statusCode: null,
        networkError: 'cert_issue_failed',
        errorDetail: err instanceof Error ? err.message : String(err),
        startedAtMs,
        completedAtMs: Date.now()
      })
      return
    }

    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    const tlsSocket = new tls.TLSSocket(clientSocket, {
      isServer: true,
      key: leaf.keyPem,
      cert: `${leaf.certPem}\n${ca.certPem}`
    })
    sockets.add(tlsSocket)
    tlsSocket.on('close', () => sockets.delete(tlsSocket))
    tunnelContexts.set(tlsSocket, { targetHost, targetPort })

    let handshakeDone = false
    let handshakeRecorded = false
    const recordHandshakeFailure = (detail: string) => {
      if (handshakeDone || handshakeRecorded) return
      handshakeRecorded = true
      session.record({
        method: 'CONNECT',
        url: `https://${targetHost}:${targetPort}`,
        statusCode: null,
        networkError: 'tls_handshake_failed',
        errorDetail: detail,
        startedAtMs,
        completedAtMs: Date.now()
      })
    }

    tlsSocket.once('secure', () => {
      handshakeDone = true
    })
    tlsSocket.on('tlsClientError', (err) => {
      recordHandshakeFailure(err.message)
    })
    tlsSocket.on('error', (err) => {
      recordHandshakeFailure(err.message)
    })
    tlsSocket.on('close', () => {
      if (!handshakeDone && !handshakeRecorded) {
        recordHandshakeFailure('Client closed tunnel before completing TLS handshake (untrusted CA or pin mismatch)')
      }
    })
    clientSocket.on('end', () => {
      if (!handshakeDone && !handshakeRecorded) {
        recordHandshakeFailure('Client ended tunnel before completing TLS handshake (untrusted CA or pin mismatch)')
      }
    })
    clientSocket.on('close', () => {
      if (!handshakeDone && !handshakeRecorded) {
        recordHandshakeFailure('Client closed tunnel before completing TLS handshake (untrusted CA or pin mismatch)')
      }
    })

    if (head && head.byteLength > 0) tlsSocket.unshift(head)
    decryptedHttpsServer.emit('connection', tlsSocket)
  })

  const port = listenTcp
    ? await new Promise<number>((resolve, reject) => {
        proxyServer.once('error', reject)
        proxyServer.listen(0, '127.0.0.1', () => {
          const addr = proxyServer.address()
          if (!addr || typeof addr === 'string') reject(new Error('Failed to bind proxy port'))
          else resolve(addr.port)
        })
      })
    : 8888

  function connectInMemory(): net.Socket {
    const [clientSide, serverSide] = duplexPair()
    clientSide.on('close', () => serverSide.destroy())
    serverSide.on('close', () => clientSide.destroy())
    const clientSock = decorateDuplexAsSocket(clientSide)
    const serverSock = decorateDuplexAsSocket(serverSide)
    proxyServer.emit('connection', serverSock)
    return clientSock
  }

  return {
    port,
    ca,
    session,
    connectInMemory,
    async close() {
      for (const s of sockets) s.destroy()
      if (listenTcp) {
        await new Promise<void>((resolve) => decryptedHttpsServer.close(() => resolve()))
        await new Promise<void>((resolve) => proxyServer.close(() => resolve()))
      }
      ca.destroy()
    }
  }
}
