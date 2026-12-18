const MAX_EXCERPT_LENGTH = 512

const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\b(Bearer)\s+[A-Za-z0-9._\-+/=]{8,}/gi, '$1 [REDACTED]'],
  [/\b(Authorization\s*:\s*)(?:Basic|Token|Bearer)?\s*[^\s,;]{4,}/gi, '$1[REDACTED]'],
  [/("?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|secret|token)"?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;'"`]+)/gi, '$1[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]']
]

export interface RedactedExcerpt {
  text: string
  redacted: boolean
}

/**
 * Redacts common credential/token patterns and bounds excerpt length for safe diagnostic output.
 */
export function redactAndBoundMessage(message: string, maxLength: number = MAX_EXCERPT_LENGTH): RedactedExcerpt {
  let current = message || ''
  let redacted = false
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    const next = current.replace(pattern, replacement)
    if (next !== current) {
      redacted = true
      current = next
    }
  }
  if (current.length > maxLength) {
    current = `${current.slice(0, maxLength - 3)}...`
  }
  return { text: current, redacted }
}
