export type HttpTraceMode = 'proxy' | 'instrumentation'
export type HttpTraceCaMode = 'ephemeral' | 'persistent'
export type HttpTracePlatform = 'android' | 'ios'
export type HttpTraceStatus = 'active' | 'stopped' | 'not_found'
export type HttpStatusClass = '2xx' | '3xx' | '4xx' | '5xx' | 'error'
export type HttpAttributionMode =
  | 'device_proxy_unattributed'
  | 'app_scoped_proxy'
  | 'app_instrumentation'

export type HttpTraceFailureCode =
  | 'INVALID_ARGUMENT'
  | 'UNSUPPORTED_PLATFORM'
  | 'DEVICE_PROXY_CONFLICT'
  | 'DUPLICATE_SESSION'
  | 'USER_PROXY_ACTIVE'
  | 'OPENSSL_UNAVAILABLE'
  | 'MANUAL_CA_TRUST_REQUIRED'
  | 'PROXY_NOT_CONFIGURED'
  | 'PINNING_DETECTED'
  | 'DEBUGGER_PAUSED'
  | 'START_FAILED'

export const HTTP_TRACE_DEFAULTS = {
  mode: 'proxy' as HttpTraceMode,
  includeHeaders: false,
  includeBodies: false,
  maxEvents: 200,
  maxBodyBytes: 4096,
  maxHeaders: 32,
  caValidityMinutes: 15,
  persistentCaValidityDays: 90
} as const

export const HTTP_TRACE_LIMITS = {
  minEvents: 1,
  maxEvents: 500,
  minBodyBytes: 256,
  maxBodyBytes: 16384,
  minHeaders: 1,
  maxHeaders: 64,
  maxHostFilters: 50,
  maxWaitForMs: 30000
} as const

export const HTTP_TRACE_INSTRUMENTATION_PREFIX = 'MCP_HTTP_INSTRUMENTATION '

export interface StartHttpTraceInput {
  platform: HttpTracePlatform
  mode: HttpTraceMode
  caMode: HttpTraceCaMode
  rotateCa: boolean
  restartApp: boolean
  deviceId?: string
  appId?: string
  sessionId?: string
  includeHeaders: boolean
  includeBodies: boolean
  includeHosts?: string[]
  excludeHosts?: string[]
  maxEvents: number
  maxBodyBytes: number
  maxHeaders: number
}

export interface GetHttpTraceInput {
  sessionId: string
  limit?: number
  urlContains?: string
  method?: string
  statusClass?: HttpStatusClass
  includeHosts?: string[]
  excludeHosts?: string[]
  waitForMs?: number
  eventId?: string
  summaryOnly?: boolean
}

export interface StopHttpTraceInput {
  sessionId: string
}

export interface HttpActionAssociation {
  sessionId: string
  actionId: string
  association: 'during_action_window'
  event_time_comparable: false
  causality_note: 'Temporal association does not prove causal ownership.'
}

export interface BoundedHttpBody {
  preview: string | null
  byteLength: number
  truncated: boolean
  omittedReason: 'binary_content_type' | null
}

export interface CapturedHttpTraceEvent {
  id: string
  sessionId: string
  platform: HttpTracePlatform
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
  requestBody: BoundedHttpBody | null
  responseBody: BoundedHttpBody | null
  requestBodyByteLength?: number
  responseBodyByteLength?: number
  actionAssociation: HttpActionAssociation | null
}

export interface HttpTraceSetupGuidance {
  summary: string
  required_steps: string[]
  snippets: Record<string, string>
}

export interface HttpTraceCleanupReport {
  proxy_restored: boolean
  reverse_removed: boolean
  ca_destroyed: boolean
  stream_stopped: boolean
  warnings: string[]
}

function readBoundedInt(
  value: unknown,
  field: string,
  min: number,
  max: number,
  fallback: number
): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`INVALID_ARGUMENT: ${field} must be an integer between ${min} and ${max}`)
  }
  return value
}

function readOptionalBool(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') {
    throw new Error(`INVALID_ARGUMENT: ${field} must be a boolean`)
  }
  return value
}

function readOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`INVALID_ARGUMENT: ${field} must be a non-empty string`)
  }
  return value.trim()
}

function readOptionalHostList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    throw new Error(`INVALID_ARGUMENT: ${field} must be an array of non-empty host strings`)
  }
  if (value.length > HTTP_TRACE_LIMITS.maxHostFilters) {
    throw new Error(`INVALID_ARGUMENT: ${field} supports at most ${HTTP_TRACE_LIMITS.maxHostFilters} entries`)
  }
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new Error(`INVALID_ARGUMENT: ${field} entries must be non-empty strings`)
    }
    const normalized = item.trim().toLowerCase().replace(/^\*\./, '').replace(/^\./, '')
    if (normalized.length === 0) {
      throw new Error(`INVALID_ARGUMENT: ${field} entries must contain a valid host`)
    }
    out.push(normalized)
  }
  return out
}

export function validateStartHttpTraceInput(raw: Record<string, unknown>): StartHttpTraceInput {
  const platform = raw.platform
  if (platform !== 'android' && platform !== 'ios') {
    throw new Error('INVALID_ARGUMENT: platform must be "android" or "ios"')
  }
  const mode = raw.mode === undefined ? HTTP_TRACE_DEFAULTS.mode : raw.mode
  if (mode !== 'proxy' && mode !== 'instrumentation') {
    throw new Error('INVALID_ARGUMENT: mode must be "proxy" or "instrumentation"')
  }
  const appId = readOptionalString(raw.appId, 'appId')
  if (mode === 'instrumentation' && !appId) {
    throw new Error('INVALID_ARGUMENT: appId is required when mode is "instrumentation"')
  }
  const defaultCaMode: HttpTraceCaMode = platform === 'android' ? 'persistent' : 'ephemeral'
  const caModeRaw = raw.caMode === undefined ? defaultCaMode : raw.caMode
  if (caModeRaw !== 'ephemeral' && caModeRaw !== 'persistent') {
    throw new Error('INVALID_ARGUMENT: caMode must be "ephemeral" or "persistent"')
  }
  const rotateCa = readOptionalBool(raw.rotateCa, 'rotateCa', false)
  if (rotateCa && (mode !== 'proxy' || caModeRaw !== 'persistent')) {
    throw new Error('INVALID_ARGUMENT: rotateCa requires mode="proxy" and caMode="persistent"')
  }
  const restartApp = readOptionalBool(raw.restartApp, 'restartApp', false)
  if (restartApp && !appId) {
    throw new Error('INVALID_ARGUMENT: appId is required when restartApp is true')
  }
  return {
    platform,
    mode,
    caMode: caModeRaw,
    rotateCa,
    restartApp,
    deviceId: readOptionalString(raw.deviceId, 'deviceId'),
    appId,
    sessionId: readOptionalString(raw.sessionId, 'sessionId'),
    includeHeaders: readOptionalBool(raw.includeHeaders, 'includeHeaders', HTTP_TRACE_DEFAULTS.includeHeaders),
    includeBodies: readOptionalBool(raw.includeBodies, 'includeBodies', HTTP_TRACE_DEFAULTS.includeBodies),
    includeHosts: readOptionalHostList(raw.includeHosts, 'includeHosts'),
    excludeHosts: readOptionalHostList(raw.excludeHosts, 'excludeHosts'),
    maxEvents: readBoundedInt(raw.maxEvents, 'maxEvents', HTTP_TRACE_LIMITS.minEvents, HTTP_TRACE_LIMITS.maxEvents, HTTP_TRACE_DEFAULTS.maxEvents),
    maxBodyBytes: readBoundedInt(raw.maxBodyBytes, 'maxBodyBytes', HTTP_TRACE_LIMITS.minBodyBytes, HTTP_TRACE_LIMITS.maxBodyBytes, HTTP_TRACE_DEFAULTS.maxBodyBytes),
    maxHeaders: readBoundedInt(raw.maxHeaders, 'maxHeaders', HTTP_TRACE_LIMITS.minHeaders, HTTP_TRACE_LIMITS.maxHeaders, HTTP_TRACE_DEFAULTS.maxHeaders)
  }
}

const VALID_STATUS_CLASSES = new Set<HttpStatusClass>(['2xx', '3xx', '4xx', '5xx', 'error'])

export function validateGetHttpTraceInput(raw: Record<string, unknown>): GetHttpTraceInput {
  const sessionId = readOptionalString(raw.sessionId, 'sessionId')
  if (!sessionId) throw new Error('INVALID_ARGUMENT: sessionId is required')
  const limit = raw.limit === undefined
    ? undefined
    : readBoundedInt(raw.limit, 'limit', HTTP_TRACE_LIMITS.minEvents, HTTP_TRACE_LIMITS.maxEvents, HTTP_TRACE_DEFAULTS.maxEvents)
  const methodRaw = readOptionalString(raw.method, 'method')
  const statusClass = raw.statusClass
  if (statusClass !== undefined && !VALID_STATUS_CLASSES.has(statusClass as HttpStatusClass)) {
    throw new Error('INVALID_ARGUMENT: statusClass must be one of 2xx, 3xx, 4xx, 5xx, error')
  }
  return {
    sessionId,
    limit,
    urlContains: readOptionalString(raw.urlContains, 'urlContains'),
    method: methodRaw ? methodRaw.toUpperCase() : undefined,
    statusClass: statusClass as HttpStatusClass | undefined,
    includeHosts: readOptionalHostList(raw.includeHosts, 'includeHosts'),
    excludeHosts: readOptionalHostList(raw.excludeHosts, 'excludeHosts'),
    waitForMs: raw.waitForMs === undefined
      ? undefined
      : readBoundedInt(raw.waitForMs, 'waitForMs', 0, HTTP_TRACE_LIMITS.maxWaitForMs, 0),
    eventId: readOptionalString(raw.eventId, 'eventId'),
    summaryOnly: raw.summaryOnly === undefined ? undefined : readOptionalBool(raw.summaryOnly, 'summaryOnly', false)
  }
}

export function validateStopHttpTraceInput(raw: Record<string, unknown>): StopHttpTraceInput {
  const sessionId = readOptionalString(raw.sessionId, 'sessionId')
  if (!sessionId) throw new Error('INVALID_ARGUMENT: sessionId is required')
  return { sessionId }
}
