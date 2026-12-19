import type { BoundedHttpBody } from '../../../contracts/http-trace.js'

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
const FALLBACK_QUERY_RE = /([?&](?:token|access_token|api_?key|key|secret|password|code|sig|auth)=)[^&#\s]*/gi
const PARTIAL_JSON_SECRET_RE = /("(?:token|access_token|refresh_token|id_token|api_?key|secret|client_secret|password|authorization|cookie|session(?:_id)?)"\s*:\s*)"[^"]*"/gi
const FORM_SECRET_RE = /\b((?:token|access_token|api_?key|secret|password)=)[^&\s]+/gi

export function redactInlineSecrets(text: string): string {
  return text.replace(BEARER_RE, '$1 [REDACTED]').replace(JWT_RE, '[REDACTED]')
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
    return redactInlineSecrets(rawUrl).replace(FALLBACK_QUERY_RE, '$1[REDACTED]')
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
  return typeof value === 'string' ? redactInlineSecrets(value) : value
}

export function sanitizeBody(
  body: Buffer | null | undefined,
  contentType: string | undefined,
  maxBodyBytes = 4096
): BoundedHttpBody {
  if (!body || body.byteLength === 0) {
    return { preview: '', byteLength: 0, truncated: false, omittedReason: null }
  }
  const cleanType = (contentType ?? '').split(';')[0].trim()
  const hasNullByte = body.subarray(0, Math.min(body.byteLength, 512)).includes(0)
  if (BINARY_CONTENT_RE.test(cleanType) || hasNullByte) {
    return { preview: null, byteLength: body.byteLength, truncated: false, omittedReason: 'binary_content_type' }
  }
  const sliceWindow = Math.min(body.byteLength, maxBodyBytes * 2)
  let text = body.subarray(0, sliceWindow).toString('utf8')
  const trimmed = text.trim()
  if (body.byteLength <= maxBodyBytes * 2 && ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))) {
    try {
      text = JSON.stringify(redactJsonValue(JSON.parse(trimmed)))
    } catch {
      text = redactInlineSecrets(text)
    }
  } else {
    text = redactInlineSecrets(text)
  }
  text = text.replace(PARTIAL_JSON_SECRET_RE, '$1"[REDACTED]"').replace(FORM_SECRET_RE, '$1[REDACTED]')
  const encoded = Buffer.from(text, 'utf8')
  const truncated = body.byteLength > maxBodyBytes || encoded.byteLength > maxBodyBytes
  const preview = encoded.byteLength > maxBodyBytes ? encoded.subarray(0, maxBodyBytes).toString('utf8') : text
  return { preview, byteLength: body.byteLength, truncated, omittedReason: null }
}
