export const DIAGNOSTIC_CATEGORIES = [
  'crash',
  'app_error',
  'system_error',
  'timeout',
  'background_noise',
  'unknown'
] as const

export type DiagnosticCategory = (typeof DIAGNOSTIC_CATEGORIES)[number]

export const DEFAULT_SIGNAL_CATEGORIES: readonly DiagnosticCategory[] = [
  'crash',
  'app_error',
  'system_error',
  'timeout',
  'unknown'
]

export const DEFAULT_MAX_DIAGNOSTIC_ENTRIES = 50
export const MAX_DIAGNOSTIC_ENTRIES_LIMIT = 200

export interface DiagnosticLogsOptions {
  diagnosticMode: boolean
  includeCategories: DiagnosticCategory[]
  maxDiagnosticEntries: number
}

export type DiagnosticAttribution = 'app' | 'system' | 'unknown'

export interface DiagnosticSignalEntry {
  category: DiagnosticCategory
  rule_id: string
  reason: string
  attribution: DiagnosticAttribution
  redacted: boolean
  entry: {
    timestamp: string | null
    level: string
    tag: string
    pid: number | null
    message: string
  }
}

export interface DiagnosticLogResult {
  schema_version: '1.0'
  categories_included: DiagnosticCategory[]
  counts_by_category: Record<DiagnosticCategory, number>
  noise_summary: {
    suppressed_count: number
    by_rule: Record<string, number>
    time_bounds: { earliest: string | null; latest: string | null }
  }
  time_bounds: {
    earliest: string | null
    latest: string | null
    entry_count_with_timestamp: number
    entry_count_without_timestamp: number
  }
  truncation: {
    inspected_count: number
    returned_signal_count: number
    max_diagnostic_entries: number
    truncated: boolean
    raw_limit_applied: number
  }
  provenance: {
    platform: 'android' | 'ios'
    device_id: string
    collection_source: string
    app_id: string | null
    pid_scope: number | null
    unsupported_signals: string[]
  }
  evidence_correlation: {
    session_id: string | null
    correlation_id: string | null
    action_id: string | null
    association: string | null
    event_time_comparable: false
    causality_note: string
  }
  signals: DiagnosticSignalEntry[]
}

export function validateDiagnosticLogsOptions(input: {
  diagnosticMode?: unknown
  includeCategories?: unknown
  maxDiagnosticEntries?: unknown
}): DiagnosticLogsOptions {
  const { diagnosticMode, includeCategories, maxDiagnosticEntries } = input
  if (diagnosticMode !== undefined && typeof diagnosticMode !== 'boolean') {
    throw new Error('INVALID_ARGUMENT: diagnosticMode must be a boolean')
  }
  const enabled = diagnosticMode === true
  if (!enabled && (includeCategories !== undefined || maxDiagnosticEntries !== undefined)) {
    throw new Error('INVALID_ARGUMENT: includeCategories and maxDiagnosticEntries require diagnosticMode: true')
  }

  let categories: DiagnosticCategory[] = [...DEFAULT_SIGNAL_CATEGORIES]
  if (includeCategories !== undefined) {
    if (!Array.isArray(includeCategories) || includeCategories.length === 0) {
      throw new Error('INVALID_ARGUMENT: includeCategories must be a non-empty array of diagnostic categories')
    }
    const seen = new Set<DiagnosticCategory>()
    for (const item of includeCategories) {
      if (typeof item !== 'string' || !(DIAGNOSTIC_CATEGORIES as readonly string[]).includes(item)) {
        throw new Error(`INVALID_ARGUMENT: unsupported diagnostic category "${String(item)}"`)
      }
      seen.add(item as DiagnosticCategory)
    }
    categories = [...seen]
  }

  let maxEntries = DEFAULT_MAX_DIAGNOSTIC_ENTRIES
  if (maxDiagnosticEntries !== undefined) {
    if (
      typeof maxDiagnosticEntries !== 'number' ||
      !Number.isInteger(maxDiagnosticEntries) ||
      maxDiagnosticEntries < 1 ||
      maxDiagnosticEntries > MAX_DIAGNOSTIC_ENTRIES_LIMIT
    ) {
      throw new Error(`INVALID_ARGUMENT: maxDiagnosticEntries must be an integer between 1 and ${MAX_DIAGNOSTIC_ENTRIES_LIMIT}`)
    }
    maxEntries = maxDiagnosticEntries
  }

  return { diagnosticMode: enabled, includeCategories: categories, maxDiagnosticEntries: maxEntries }
}
