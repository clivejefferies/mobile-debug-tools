import {
  HTTP_TRACE_INSTRUMENTATION_PREFIX,
  type CapturedHttpTraceEvent,
  type HttpActionAssociation,
  type HttpAttributionMode,
  type HttpStatusClass,
  type HttpTracePlatform
} from '../../../contracts/http-trace.js'
import { redactErrorDetail, redactHeaders, redactUrl, sanitizeBody } from './redact.js'

export interface HttpTraceSessionOptions {
  sessionId: string
  platform: HttpTracePlatform
  deviceId: string
  attribution: HttpAttributionMode
  appId?: string | null
  includeHeaders: boolean
  includeBodies: boolean
  includeHosts?: string[]
  excludeHosts?: string[]
  maxHeaders: number
  maxBodyBytes: number
  maxEvents: number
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
  requestBodyByteLength?: number
  responseBody?: Buffer | null
  responseBodyByteLength?: number
}

export interface HttpEventFilter {
  limit?: number
  urlContains?: string
  method?: string
  statusClass?: HttpStatusClass
  includeHosts?: string[]
  excludeHosts?: string[]
  eventId?: string
  summaryOnly?: boolean
}

interface ActionWindow {
  sessionId: string
  actionId: string
  startedAtMs: number
  endedAtMs: number | null
}

function readHeader(
  headers: Record<string, string | string[] | undefined> | undefined,
  lowerName: string
): string | undefined {
  if (!headers) return undefined
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lowerName && v !== undefined) {
      return Array.isArray(v) ? v[0] : v
    }
  }
  return undefined
}

function matchesStatusClass(event: CapturedHttpTraceEvent, statusClass: HttpStatusClass): boolean {
  if (statusClass === 'error') return event.networkError !== null || event.statusCode === null
  if (event.statusCode === null) return false
  const bucket = Math.floor(event.statusCode / 100)
  return statusClass === `${bucket}xx`
}

function extractHostname(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '')
  } catch {
    return null
  }
}

function hostMatchesPattern(hostname: string, pattern: string): boolean {
  return hostname === pattern || hostname.endsWith(`.${pattern}`)
}

export function matchesHostFilters(rawUrl: string, includeHosts?: string[], excludeHosts?: string[]): boolean {
  const hasInclude = Boolean(includeHosts && includeHosts.length > 0)
  const hasExclude = Boolean(excludeHosts && excludeHosts.length > 0)
  if (!hasInclude && !hasExclude) return true
  const hostname = extractHostname(rawUrl)
  if (!hostname) return !hasInclude
  if (hasInclude && !includeHosts!.some((p) => hostMatchesPattern(hostname, p))) return false
  if (hasExclude && excludeHosts!.some((p) => hostMatchesPattern(hostname, p))) return false
  return true
}

function matchesEventFilter(evt: CapturedHttpTraceEvent, filter: HttpEventFilter, needle?: string): boolean {
  if (filter.eventId && evt.id !== filter.eventId) return false
  if (filter.method && evt.method !== filter.method) return false
  if (needle && !evt.url.toLowerCase().includes(needle)) return false
  if (filter.statusClass && !matchesStatusClass(evt, filter.statusClass)) return false
  if (!matchesHostFilters(evt.url, filter.includeHosts, filter.excludeHosts)) return false
  return true
}

function projectSummary(evt: CapturedHttpTraceEvent): CapturedHttpTraceEvent {
  return {
    ...evt,
    requestHeaders: null,
    responseHeaders: null,
    requestBody: null,
    responseBody: null
  }
}

export class HttpTraceSession {
  readonly sessionId: string
  readonly platform: HttpTracePlatform
  readonly deviceId: string
  readonly attribution: HttpAttributionMode
  readonly appId: string | null
  readonly includeHeaders: boolean
  readonly includeBodies: boolean
  readonly includeHosts?: string[]
  readonly excludeHosts?: string[]
  readonly maxHeaders: number
  readonly maxBodyBytes: number
  readonly maxEvents: number
  private readonly events: CapturedHttpTraceEvent[] = []
  private readonly actionWindows: ActionWindow[] = []
  private readonly listeners = new Set<(event: CapturedHttpTraceEvent | null) => void>()
  private sequence = 0
  private dropped = 0
  private tlsHandshakeFailures = 0

  constructor(options: HttpTraceSessionOptions) {
    this.sessionId = options.sessionId
    this.platform = options.platform
    this.deviceId = options.deviceId
    this.attribution = options.attribution
    this.appId = options.attribution === 'device_proxy_unattributed' ? null : (options.appId ?? null)
    this.includeHeaders = options.includeHeaders
    this.includeBodies = options.includeBodies
    this.includeHosts = options.includeHosts
    this.excludeHosts = options.excludeHosts
    this.maxHeaders = options.maxHeaders
    this.maxBodyBytes = options.maxBodyBytes
    this.maxEvents = options.maxEvents
  }

  subscribe(listener: (event: CapturedHttpTraceEvent | null) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  notifyStopped(): void {
    for (const listener of [...this.listeners]) listener(null)
  }

  associateActionWindow(sessionId: string, actionId: string, startedAtMs: number, endedAtMs: number): void {
    const existing = this.actionWindows.find((w) => w.sessionId === sessionId && w.actionId === actionId)
    if (existing) {
      existing.startedAtMs = startedAtMs
      existing.endedAtMs = endedAtMs
    } else {
      if (this.actionWindows.length >= 100) this.actionWindows.shift()
      this.actionWindows.push({ sessionId, actionId, startedAtMs, endedAtMs })
    }
    for (const evt of this.events) {
      if (evt.actionAssociation === null && evt.completedAtMs >= startedAtMs && evt.startedAtMs <= endedAtMs) {
        evt.actionAssociation = {
          sessionId,
          actionId,
          association: 'during_action_window',
          event_time_comparable: false,
          causality_note: 'Temporal association does not prove causal ownership.'
        }
      }
    }
  }

  private matchAction(startedAtMs: number, completedAtMs: number): HttpActionAssociation | null {
    for (let i = this.actionWindows.length - 1; i >= 0; i -= 1) {
      const win = this.actionWindows[i]
      const end = win.endedAtMs ?? Infinity
      if (completedAtMs >= win.startedAtMs && startedAtMs <= end) {
        return {
          sessionId: win.sessionId,
          actionId: win.actionId,
          association: 'during_action_window',
          event_time_comparable: false,
          causality_note: 'Temporal association does not prove causal ownership.'
        }
      }
    }
    return null
  }

  private resolveBodies(
    input: RawHttpEventInput,
    reqContentType: string | undefined,
    resContentType: string | undefined
  ) {
    if (!this.includeBodies) return { requestBody: null, responseBody: null }
    return {
      requestBody: sanitizeBody(input.requestBody, reqContentType, this.maxBodyBytes, input.requestBodyByteLength),
      responseBody: sanitizeBody(input.responseBody, resContentType, this.maxBodyBytes, input.responseBodyByteLength)
    }
  }

  private resolveHeaders(input: RawHttpEventInput) {
    if (!this.includeHeaders) {
      return { requestHeaders: null, responseHeaders: null, headersTruncated: false }
    }
    const req = redactHeaders(input.requestHeaders, this.maxHeaders)
    const res = redactHeaders(input.responseHeaders, this.maxHeaders)
    return {
      requestHeaders: req.headers,
      responseHeaders: res.headers,
      headersTruncated: req.truncated || res.truncated
    }
  }

  private buildEvent(input: RawHttpEventInput): CapturedHttpTraceEvent {
    const headers = this.resolveHeaders(input)
    const statusCode = input.statusCode
    const networkError = input.networkError ?? null
    const isSuccess = networkError === null && statusCode !== null && statusCode >= 200 && statusCode < 400
    const isUnattributed = this.attribution === 'device_proxy_unattributed'
    const bodies = this.resolveBodies(
      input,
      readHeader(input.requestHeaders, 'content-type'),
      readHeader(input.responseHeaders, 'content-type')
    )
    return {
      id: `${this.sessionId}-evt-${++this.sequence}`,
      sessionId: this.sessionId,
      platform: this.platform,
      deviceId: this.deviceId,
      attribution: this.attribution,
      appId: isUnattributed ? null : (input.appId ?? this.appId),
      pid: isUnattributed ? null : (input.pid ?? null),
      method: input.method.toUpperCase(),
      url: redactUrl(input.url),
      statusCode,
      status: isSuccess ? 'success' : 'failure',
      networkError,
      errorDetail: input.errorDetail ? redactErrorDetail(input.errorDetail, 256) : null,
      startedAtMs: input.startedAtMs,
      completedAtMs: input.completedAtMs,
      durationMs: Math.max(0, input.completedAtMs - input.startedAtMs),
      requestHeaders: headers.requestHeaders,
      responseHeaders: headers.responseHeaders,
      headersTruncated: headers.headersTruncated,
      requestBody: bodies.requestBody,
      responseBody: bodies.responseBody,
      requestBodyByteLength: input.requestBodyByteLength ?? input.requestBody?.byteLength ?? 0,
      responseBodyByteLength: input.responseBodyByteLength ?? input.responseBody?.byteLength ?? 0,
      actionAssociation: this.matchAction(input.startedAtMs, input.completedAtMs)
    }
  }

  record(input: RawHttpEventInput): CapturedHttpTraceEvent | null {
    if (!matchesHostFilters(input.url, this.includeHosts, this.excludeHosts)) return null
    if (input.networkError === 'tls_handshake_failed') this.tlsHandshakeFailures += 1
    const event = this.buildEvent(input)
    if (this.events.length >= this.maxEvents) {
      this.events.shift()
      this.dropped += 1
    }
    this.events.push(event)
    for (const listener of [...this.listeners]) listener(event)
    return event
  }

  query(filter: HttpEventFilter = {}): {
    events: CapturedHttpTraceEvent[]
    eventCount: number
    droppedEvents: number
    maxEvents: number
    tlsHandshakeFailures: number
    truncated: boolean
  } {
    const needle = filter.urlContains?.toLowerCase()
    const filtered = this.events.filter((evt) => matchesEventFilter(evt, filter, needle))
    const capped = filter.limit !== undefined && filtered.length > filter.limit
    const sliced = capped ? filtered.slice(filtered.length - filter.limit!) : filtered
    const events = filter.summaryOnly && !filter.eventId ? sliced.map(projectSummary) : sliced
    return {
      events,
      eventCount: this.events.length,
      droppedEvents: this.dropped,
      maxEvents: this.maxEvents,
      tlsHandshakeFailures: this.tlsHandshakeFailures,
      truncated: capped || this.dropped > 0
    }
  }
}

interface ParsedInstrumentationPayload {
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

function decodeOptionalBody(base64?: string | null, text?: string | null): Buffer | null {
  if (typeof base64 === 'string' && base64.length > 0) return Buffer.from(base64, 'base64')
  if (typeof text === 'string') return Buffer.from(text, 'utf8')
  return null
}

export function parseInstrumentationLine(
  line: string,
  session: HttpTraceSession,
  expectedAppId?: string
): CapturedHttpTraceEvent | null {
  const idx = line.indexOf(HTTP_TRACE_INSTRUMENTATION_PREFIX)
  if (idx === -1) return null
  try {
    const parsed = JSON.parse(line.slice(idx + HTTP_TRACE_INSTRUMENTATION_PREFIX.length).trim()) as ParsedInstrumentationPayload
    if (!parsed.method || !parsed.url) return null
    if (expectedAppId && parsed.appId !== expectedAppId) return null
    const completed = typeof parsed.completedAtMs === 'number' ? parsed.completedAtMs : Date.now()
    const duration = typeof parsed.durationMs === 'number' ? parsed.durationMs : 0
    const started = typeof parsed.startedAtMs === 'number' ? parsed.startedAtMs : completed - duration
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
      requestBody: decodeOptionalBody(parsed.requestBodyBase64, parsed.requestBody),
      responseBody: decodeOptionalBody(parsed.responseBodyBase64, parsed.responseBody)
    })
  } catch {
    return null
  }
}
