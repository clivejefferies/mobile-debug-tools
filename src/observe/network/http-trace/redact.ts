import type { BoundedHttpBody } from '../../../contracts/http-trace.js'

const SENSITIVE_NORMALIZED_KEYS = new Set([
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken',
  'apikey', 'key', 'secret', 'clientsecret', 'password', 'passwd', 'pwd',
  'code', 'sig', 'signature', 'auth', 'authorization', 'proxyauthorization',
  'cookie', 'setcookie', 'session', 'sessionid', 'sessiontoken', 'sessionkey', 'sessionsecret',
  'phpsessid', 'jsessionid', 'connectsid', 'xapikey', 'xauthtoken', 'xaccesstoken'
])

/** Keys that commonly wrap non-secret domain objects (e.g. data.session, data.auth) while still being sensitive when scalar. */
const DOMAIN_OBJECT_KEYS = new Set(['session', 'auth'])

const SENSITIVE_HEADER_SUBSTRINGS = ['token', 'secret', 'key', 'auth', 'cookie'] as const

const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g
const BINARY_CONTENT_RE = /^(?:application\/(?:octet-stream|pdf|zip|gzip|x-gzip|protobuf|x-protobuf|grpc)|image\/|audio\/|video\/|font\/)/i
const URL_IN_TEXT_RE = /https?:\/\/[^\s"'<>)]+/gi
const JSON_STRING_PAIR_RE = /("([^"\\]+)"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)("|$)/g
const JSON_SCALAR_PAIR_RE = /("([^"\\]+)"\s*:\s*)(?!["{\[])([^,\s}\]]+)/g
const KV_PAIR_RE = /(^|[?&#\s])([^=&#\s]+)=([^&#\s]*)/g

export function isSensitiveKey(rawKey: string): boolean {
  let decoded = rawKey
  try {
    decoded = decodeURIComponent(rawKey)
  } catch {
    // keep raw key if percent-encoding is malformed
  }
  const normalized = decoded.toLowerCase().replace(/[^a-z0-9]/g, '')
  return SENSITIVE_NORMALIZED_KEYS.has(normalized)
}

export function isSensitiveHeader(rawHeader: string): boolean {
  if (isSensitiveKey(rawHeader)) return true
  const normalized = rawHeader.toLowerCase().replace(/[^a-z0-9]/g, '')
  return SENSITIVE_HEADER_SUBSTRINGS.some((sub) => normalized.includes(sub))
}

export function redactInlineSecrets(text: string): string {
  return text.replace(BEARER_RE, '$1 [REDACTED]').replace(JWT_RE, '[REDACTED]')
}

function redactKeyValuePairs(input: string): string {
  return input.replace(KV_PAIR_RE, (full, prefix: string, key: string, value: string) => {
    if (isSensitiveKey(key)) return `${prefix}${key}=[REDACTED]`
    return `${prefix}${key}=${redactInlineSecrets(value)}`
  })
}

function redactFragment(rawHash: string): string {
  if (!rawHash || rawHash === '#') return rawHash
  const body = rawHash.slice(1)
  if (body.includes('=')) {
    return `#${redactKeyValuePairs(body)}`
  }
  return `#${redactInlineSecrets(body)}`
}

export function redactUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const hadCredentials = parsed.username !== '' || parsed.password !== ''
    parsed.username = ''
    parsed.password = ''
    const redactedParams: string[] = []
    for (const [key, value] of parsed.searchParams.entries()) {
      const safeVal = isSensitiveKey(key)
        ? '[REDACTED]'
        : encodeURIComponent(redactInlineSecrets(value))
      redactedParams.push(`${encodeURIComponent(key)}=${safeVal}`)
    }
    const safeHash = redactFragment(parsed.hash)
    parsed.search = ''
    parsed.hash = ''
    const base = parsed.toString()
    const withCreds = hadCredentials ? base.replace(/^([a-z]+:\/\/)/i, '$1[REDACTED]@') : base
    const querySuffix = redactedParams.length > 0 ? `?${redactedParams.join('&')}` : ''
    return `${withCreds}${querySuffix}${safeHash}`
  } catch {
    return redactKeyValuePairs(redactInlineSecrets(rawUrl))
  }
}

export function redactErrorDetail(detail: string, maxChars = 256): string {
  const withRedactedUrls = detail.replace(URL_IN_TEXT_RE, (match) => redactUrl(match))
  return redactKeyValuePairs(redactInlineSecrets(withRedactedUrls)).slice(0, maxChars)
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
    if (isSensitiveHeader(key)) {
      out[key] = '[REDACTED]'
    } else {
      const withSafeUrls = joined.replace(URL_IN_TEXT_RE, (match) => redactUrl(match))
      out[key] = redactInlineSecrets(withSafeUrls)
    }
  }
  return { headers: out, truncated }
}

function isDomainObjectKey(rawKey: string): boolean {
  const normalized = rawKey.toLowerCase().replace(/[^a-z0-9]/g, '')
  return DOMAIN_OBJECT_KEYS.has(normalized)
}

function redactJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactJsonValue)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const isPlainObj = v !== null && typeof v === 'object' && !Array.isArray(v)
      if (isSensitiveKey(k)) {
        out[k] = isPlainObj && isDomainObjectKey(k) ? redactJsonValue(v) : '[REDACTED]'
      } else {
        out[k] = redactJsonValue(v)
      }
    }
    return out
  }
  return typeof value === 'string' ? redactInlineSecrets(value) : value
}

function redactPartialJsonSecrets(text: string): string {
  return text
    .replace(JSON_STRING_PAIR_RE, (full, prefix: string, key: string, _val: string, closing: string) => {
      if (!isSensitiveKey(key)) return full
      return `${prefix}[REDACTED]${closing}`
    })
    .replace(JSON_SCALAR_PAIR_RE, (full, prefix: string, key: string) => {
      if (!isSensitiveKey(key)) return full
      return `${prefix}"[REDACTED]"`
    })
}

export function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false }
  let bytes = 0
  let endIndex = 0
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > maxBytes) break
    bytes += chBytes
    endIndex += ch.length
  }
  return { text: text.slice(0, endIndex), truncated: true }
}

export function sanitizeBody(
  body: Buffer | null | undefined,
  contentType: string | undefined,
  maxBodyBytes = 4096,
  actualByteLength?: number
): BoundedHttpBody {
  const byteLength = actualByteLength ?? body?.byteLength ?? 0
  if (!body || byteLength === 0) {
    return { preview: '', byteLength: 0, truncated: false, omittedReason: null }
  }
  const cleanType = (contentType ?? '').split(';')[0].trim().toLowerCase()
  const hasNullByte = body.subarray(0, Math.min(body.byteLength, 512)).includes(0)
  if (BINARY_CONTENT_RE.test(cleanType) || hasNullByte) {
    return { preview: null, byteLength, truncated: false, omittedReason: 'binary_content_type' }
  }
  const sliceWindow = Math.min(body.byteLength, maxBodyBytes * 2)
  let text = body.subarray(0, sliceWindow).toString('utf8')
  const trimmed = text.trim()
  const isCompleteJson = byteLength <= maxBodyBytes * 2 &&
    ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))

  if (isCompleteJson) {
    try {
      text = JSON.stringify(redactJsonValue(JSON.parse(trimmed)))
    } catch {
      text = redactInlineSecrets(text)
    }
  } else if (cleanType === 'application/x-www-form-urlencoded') {
    text = redactKeyValuePairs(redactInlineSecrets(text))
  } else {
    text = redactInlineSecrets(text)
  }

  text = redactKeyValuePairs(redactPartialJsonSecrets(text))
  const cut = truncateUtf8Bytes(text, maxBodyBytes)
  return {
    preview: cut.text,
    byteLength,
    truncated: byteLength > maxBodyBytes || cut.truncated,
    omittedReason: null
  }
}
