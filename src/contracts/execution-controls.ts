import { AsyncLocalStorage } from 'node:async_hooks'
import { z } from 'zod'

export const verificationModes = ['none', 'light', 'full'] as const
export const responseModes = ['compact', 'debug'] as const
export const verificationModeSchema = z.enum(verificationModes)
export const responseModeSchema = z.enum(responseModes)
export type VerificationMode = z.infer<typeof verificationModeSchema>
export type ResponseMode = z.infer<typeof responseModeSchema>

export const verificationModeJson = { type: 'string', enum: [...verificationModes] }
export const responseModeJson = { type: 'string', enum: [...responseModes] }

export const compactActionResponseModeTools = new Set([
  'start_app', 'restart_app', 'tap', 'tap_element', 'swipe', 'scroll_to_element', 'type_text', 'press_back'
])

const defaultResponseModeStore = new AsyncLocalStorage<ResponseMode>()
let configuredDefaultResponseMode: ResponseMode = 'debug'

export function withDefaultResponseMode<T>(mode: ResponseMode, fn: () => T): T {
  return defaultResponseModeStore.run(mode, fn)
}

export function getDefaultResponseMode(): ResponseMode {
  return defaultResponseModeStore.getStore() ?? configuredDefaultResponseMode
}

export function setDefaultResponseMode(mode: ResponseMode): void {
  if (!responseModes.includes(mode)) {
    throw new Error(`Invalid default response mode: ${String(mode)}. Valid values: ${responseModes.join(', ')}`)
  }
  configuredDefaultResponseMode = mode
}

export function parseDefaultResponseMode(raw?: string): ResponseMode {
  if (raw === undefined) return 'debug'
  const normalized = raw.trim().toLowerCase()
  if ((responseModes as readonly string[]).includes(normalized)) return normalized as ResponseMode
  throw new Error(`Invalid default response mode: ${raw}. Valid values: ${responseModes.join(', ')}`)
}

export function extractDefaultResponseModeCliArg(argv: readonly string[]): string | undefined {
  let value: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith('--default-response-mode=')) {
      value = arg.slice('--default-response-mode='.length)
    } else if (arg === '--default-response-mode') {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`Missing value for --default-response-mode. Valid values: ${responseModes.join(', ')}`)
      }
      value = next
      i++
    }
  }
  return value
}

export function resolveDefaultResponseModeConfig(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): ResponseMode {
  const cliValue = extractDefaultResponseModeCliArg(argv)
  return parseDefaultResponseMode(cliValue ?? env.MCP_DEFAULT_RESPONSE_MODE)
}

function resolveResponseMode(raw: unknown, fallback?: ResponseMode): ResponseMode {
  return ((typeof raw === 'string' ? raw : undefined) as ResponseMode | undefined) ?? fallback ?? getDefaultResponseMode()
}

export function interactionControls(args: Record<string, unknown>, fallbackResponseMode?: ResponseMode) {
  const verificationMode = ((typeof args.verificationMode === 'string' ? args.verificationMode : undefined) as VerificationMode | undefined) ?? 'full'
  const responseMode = resolveResponseMode(args.responseMode, fallbackResponseMode)
  if (!verificationModes.includes(verificationMode) || !responseModes.includes(responseMode)) throw new Error('INVALID_ARGUMENT')
  for (const key of ['verificationMode', 'responseMode']) if (args[key] !== undefined && typeof args[key] !== 'string') throw new Error('INVALID_ARGUMENT')
  for (const key of ['actionTimeoutMs', 'verificationTimeoutMs']) if (args[key] !== undefined && (typeof args[key] !== 'number' || !Number.isInteger(args[key]))) throw new Error('INVALID_ARGUMENT')
  const actionTimeoutMs = (typeof args.actionTimeoutMs === 'number' && Number.isFinite(args.actionTimeoutMs) ? args.actionTimeoutMs : undefined)
  const verificationTimeoutMs = (typeof args.verificationTimeoutMs === 'number' && Number.isFinite(args.verificationTimeoutMs) ? args.verificationTimeoutMs : undefined)
  return { verificationMode, responseMode,
    actionTimeoutMs: actionTimeoutMs === undefined ? undefined : Math.max(100, Math.min(30000, actionTimeoutMs)),
    verificationTimeoutMs: verificationTimeoutMs === undefined ? 3000 : Math.max(100, Math.min(60000, verificationTimeoutMs)) }

}

