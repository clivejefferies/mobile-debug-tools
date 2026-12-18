import {
  DIAGNOSTIC_CATEGORIES,
  type DiagnosticAttribution,
  type DiagnosticCategory,
  type DiagnosticLogResult,
  type DiagnosticLogsOptions,
  type DiagnosticSignalEntry
} from '../../contracts/diagnostic-logs.js'
import type { StructuredLogEntry } from '../../types.js'
import { redactAndBoundMessage } from './redact.js'

const MAX_INSPECTED_MESSAGE_CHARS = 2048

const SYSTEM_TAGS = [
  'systemserver',
  'activitymanager',
  'windowmanager',
  'packagemanager',
  'inputdispatcher',
  'surfaceflinger',
  'springboard',
  'launchd',
  'backboardd',
  'kernel',
  'zygote',
  'art'
]

const NOISE_RULES: ReadonlyArray<{ ruleId: string; tagPattern: RegExp; reason: string }> = [
  { ruleId: 'noise.gc_routine', tagPattern: /^(?:dalvikvm|art|gc)$/i, reason: 'Routine runtime/GC log at non-error level' },
  { ruleId: 'noise.graphics_routine', tagPattern: /^(?:openglrenderer|hwui|choreographer|mali|adreno)$/i, reason: 'Routine UI/graphics frame log at non-error level' },
  { ruleId: 'noise.audio_thermal', tagPattern: /^(?:audiotrack|audioflinger|thermal|powermanagerservice)$/i, reason: 'Routine audio/power/thermal telemetry at non-error level' },
  { ruleId: 'noise.ios_system_chatter', tagPattern: /(?:coreanalytics|runningboardd|cfnetwork|nsurlsession|mobileasset)/i, reason: 'Routine iOS daemon/framework chatter at non-error level' }
]

interface Classification {
  category: DiagnosticCategory
  ruleId: string
  reason: string
}

export interface DiagnosticFilterInput {
  logs: StructuredLogEntry[]
  platform: 'android' | 'ios'
  deviceId: string
  collectionSource: string
  appId?: string
  pidScope?: number | null
  rawLimitApplied: number
  options: DiagnosticLogsOptions
  evidence?: {
    session_id: string | null
    correlation_id: string | null
    action_id: string | null
    association: string | null
  }
}

function normalizeText(value: string): string {
  return value.length > MAX_INSPECTED_MESSAGE_CHARS ? value.slice(0, MAX_INSPECTED_MESSAGE_CHARS) : value
}

function isErrorOrWarn(level: string): boolean {
  const upper = (level || '').toUpperCase()
  return upper === 'ERROR' || upper === 'WARN'
}

function isCrashMessage(msg: string, tag: string, errOrWarn: boolean): boolean {
  if (/\b(?:FATAL EXCEPTION|Terminating app due to uncaught exception)\b|\*\*\* Terminating app/i.test(msg)) return true
  if (tag === 'AndroidRuntime' && /FATAL EXCEPTION|Process: .* PID:/i.test(msg)) return true
  if (/^Fatal signal \d+/i.test(msg)) return true
  return errOrWarn && /\b(?:Fatal signal|SIGSEGV|SIGABRT|EXC_BAD_ACCESS|EXC_CRASH)\b/i.test(msg)
}

function isTimeoutMessage(msg: string, errOrWarn: boolean): boolean {
  if (/\b(?:ANR in|Application Not Responding|Input dispatching timed out)\b/i.test(msg)) return true
  return errOrWarn && /\b(?:SocketTimeoutException|TimeoutException|timed out|timeout after|watchdog)\b/i.test(msg)
}

function classifyEntry(entry: StructuredLogEntry): Classification {
  const level = (entry.level || '').toUpperCase()
  const tag = entry.tag || ''
  const msg = normalizeText(entry.message || '')
  const errOrWarn = isErrorOrWarn(level)

  if (isCrashMessage(msg, tag, errOrWarn)) {
    return { category: 'crash', ruleId: 'crash.fatal_signal_or_exception', reason: 'Fatal crash or uncaught exception marker detected' }
  }

  if (isTimeoutMessage(msg, errOrWarn)) {
    return { category: 'timeout', ruleId: 'timeout.anr_or_operation', reason: 'ANR, watchdog, or error-level timeout indicator detected' }
  }

  if (errOrWarn || /\b(?:Exception|Error):/i.test(msg) && !/\b(?:loaded|enabled|disabled|config|setting)\b/i.test(msg)) {
    return { category: 'app_error', ruleId: 'error.level_or_exception', reason: `Log level ${level || 'UNKNOWN'} or structured exception header` }
  }

  for (const rule of NOISE_RULES) {
    if (rule.tagPattern.test(tag)) {
      return { category: 'background_noise', ruleId: rule.ruleId, reason: rule.reason }
    }
  }

  if (level === 'VERBOSE' || level === 'DEBUG') {
    return { category: 'background_noise', ruleId: 'noise.verbose_or_debug', reason: `Non-error ${level} entry without failure markers` }
  }

  return { category: 'unknown', ruleId: 'unknown.unclassified', reason: 'No deterministic failure or noise rule matched' }
}

function matchesSystemTag(tagLower: string): boolean {
  return SYSTEM_TAGS.some(sys =>
    tagLower === sys ||
    tagLower.startsWith(`${sys}.`) ||
    tagLower.startsWith(`${sys}/`) ||
    tagLower.endsWith(`.${sys}`)
  )
}

function resolveAttribution(
  entry: StructuredLogEntry,
  appId?: string,
  pidScope?: number | null
): DiagnosticAttribution {
  if (typeof pidScope === 'number' && entry.pid === pidScope) return 'app'
  const tagLower = (entry.tag || '').toLowerCase()
  if (appId && tagLower) {
    const appLower = appId.toLowerCase()
    const simpleName = appLower.split('.').pop() || appLower
    if (tagLower === appLower || tagLower === simpleName || tagLower.startsWith(`${appLower}.`)) {
      return 'app'
    }
  }
  if (tagLower && matchesSystemTag(tagLower)) return 'system'
  return 'unknown'
}

function finalizeCategory(
  base: Classification,
  attribution: DiagnosticAttribution
): Classification {
  if (base.category === 'app_error' && attribution === 'system') {
    return {
      category: 'system_error',
      ruleId: 'error.system_component',
      reason: 'Error/warning attributed to system tag or subsystem'
    }
  }
  if (base.category === 'app_error' && attribution === 'unknown') {
    return {
      category: 'unknown',
      ruleId: 'unknown.unattributed_error',
      reason: 'Error/warning without established app or system attribution'
    }
  }
  return base
}

function updateBounds(bounds: { earliest: number | null; latest: number | null }, ts: string | null): boolean {
  if (!ts) return false
  const ms = new Date(ts).getTime()
  if (Number.isNaN(ms)) return false
  bounds.earliest = bounds.earliest === null ? ms : Math.min(bounds.earliest, ms)
  bounds.latest = bounds.latest === null ? ms : Math.max(bounds.latest, ms)
  return true
}

function emptyCounts(): Record<DiagnosticCategory, number> {
  return {
    crash: 0,
    app_error: 0,
    system_error: 0,
    timeout: 0,
    background_noise: 0,
    unknown: 0
  }
}

function computeUnsupportedSignals(total: number, missingPid: number, missingTag: number, withTs: number): string[] {
  if (total === 0) return []
  const unsupported: string[] = []
  if (missingPid === total) unsupported.push('missing_pid_attribution')
  if (missingTag === total) unsupported.push('missing_tag_attribution')
  if (withTs === 0) unsupported.push('missing_timestamps')
  return unsupported
}

function toIsoBounds(bounds: { earliest: number | null; latest: number | null }) {
  return {
    earliest: bounds.earliest !== null ? new Date(bounds.earliest).toISOString() : null,
    latest: bounds.latest !== null ? new Date(bounds.latest).toISOString() : null
  }
}

interface FilterAccumulator {
  counts: Record<DiagnosticCategory, number>
  noiseByRule: Record<string, number>
  totalBounds: { earliest: number | null; latest: number | null }
  noiseBounds: { earliest: number | null; latest: number | null }
  withTs: number
  withoutTs: number
  missingPidCount: number
  missingTagCount: number
  matchedSignals: DiagnosticSignalEntry[]
}

function accumulateEntry(
  acc: FilterAccumulator,
  entry: StructuredLogEntry,
  includeSet: Set<DiagnosticCategory>,
  appId?: string,
  pidScope?: number | null
) {
  if (updateBounds(acc.totalBounds, entry.timestamp)) acc.withTs += 1
  else acc.withoutTs += 1
  if (entry.pid === null || entry.pid === undefined) acc.missingPidCount += 1
  if (!entry.tag) acc.missingTagCount += 1

  const attribution = resolveAttribution(entry, appId, pidScope)
  const classified = finalizeCategory(classifyEntry(entry), attribution)
  acc.counts[classified.category] += 1

  if (classified.category === 'background_noise' && !includeSet.has('background_noise')) {
    acc.noiseByRule[classified.ruleId] = (acc.noiseByRule[classified.ruleId] || 0) + 1
    updateBounds(acc.noiseBounds, entry.timestamp)
    return
  }
  if (!includeSet.has(classified.category)) return

  const excerpt = redactAndBoundMessage(entry.message || '')
  acc.matchedSignals.push({
    category: classified.category,
    rule_id: classified.ruleId,
    reason: classified.reason,
    attribution,
    redacted: excerpt.redacted,
    entry: { ...entry, message: excerpt.text }
  })
}

/**
 * Classifies raw structured logs into an opt-in, bounded diagnostic signal view.
 */
export function buildDiagnosticLogResult(input: DiagnosticFilterInput): DiagnosticLogResult {
  const includeSet = new Set<DiagnosticCategory>(input.options.includeCategories)
  const acc: FilterAccumulator = {
    counts: emptyCounts(),
    noiseByRule: {},
    totalBounds: { earliest: null, latest: null },
    noiseBounds: { earliest: null, latest: null },
    withTs: 0,
    withoutTs: 0,
    missingPidCount: 0,
    missingTagCount: 0,
    matchedSignals: []
  }

  for (const entry of input.logs) {
    accumulateEntry(acc, entry, includeSet, input.appId, input.pidScope)
  }

  const maxEntries = input.options.maxDiagnosticEntries
  const truncated = acc.matchedSignals.length > maxEntries
  const signals = truncated ? acc.matchedSignals.slice(-maxEntries) : acc.matchedSignals

  return {
    schema_version: '1.0',
    categories_included: DIAGNOSTIC_CATEGORIES.filter(c => includeSet.has(c)),
    counts_by_category: acc.counts,
    noise_summary: {
      suppressed_count: Object.values(acc.noiseByRule).reduce((sum, n) => sum + n, 0),
      by_rule: acc.noiseByRule,
      time_bounds: toIsoBounds(acc.noiseBounds)
    },
    time_bounds: {
      ...toIsoBounds(acc.totalBounds),
      entry_count_with_timestamp: acc.withTs,
      entry_count_without_timestamp: acc.withoutTs
    },
    truncation: {
      inspected_count: input.logs.length,
      returned_signal_count: signals.length,
      max_diagnostic_entries: maxEntries,
      truncated,
      raw_limit_applied: input.rawLimitApplied
    },
    provenance: {
      platform: input.platform,
      device_id: input.deviceId,
      collection_source: input.collectionSource,
      app_id: input.appId ?? null,
      pid_scope: input.pidScope ?? null,
      unsupported_signals: computeUnsupportedSignals(input.logs.length, acc.missingPidCount, acc.missingTagCount, acc.withTs)
    },
    evidence_correlation: {
      session_id: input.evidence?.session_id ?? null,
      correlation_id: input.evidence?.correlation_id ?? null,
      action_id: input.evidence?.action_id ?? null,
      association: input.evidence?.association ?? null,
      event_time_comparable: false,
      causality_note: 'Evidence association and time bounds do not prove causal ownership.'
    },
    signals
  }
}
