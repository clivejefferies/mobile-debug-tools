import { z } from 'zod'
import { selectorSchema as selector, selectorJson } from './selector.js'

export interface DeviceTarget { platform?: 'android' | 'ios'; deviceId?: string }
export type ScrollSelector = { text?: string; resourceId?: string; contentDesc?: string; className?: string }
const pollIntervalMs = z.number().int().min(50).max(1000).optional()
export const waitForSchema = z.object({
  condition: z.enum(['exists', 'visible', 'clickable']).optional(),
  timeoutMs: z.number().int().min(100).max(10000).optional(), pollIntervalMs,
  match: z.object({ index: z.number().int().nonnegative().optional() }).strict().optional()
}).strict()
export const targetFields = { selector: selector.optional(), elementId: z.string().min(1).optional() }
export const exactlyOneTarget = (value: { selector?: unknown, elementId?: string }) => Number(!!value.selector) + Number(!!value.elementId) === 1
export const tapElementControlsSchema = z.object({
  elementId: z.string().min(1).optional(), selector: selector.optional(), waitFor: waitForSchema.optional()
}).strict().refine(value => Number(!!value.elementId) + Number(!!value.selector) === 1 && (!value.elementId || !value.waitFor))

export const LONG_PRESS_DEFAULT_DURATION_MS = 800
export const LONG_PRESS_MIN_DURATION_MS = 300
export const LONG_PRESS_MAX_DURATION_MS = 5000

export const longPressControlsSchema = z.object({
  elementId: z.string().min(1).optional(),
  selector: selector.optional(),
  waitFor: waitForSchema.optional(),
  x: z.number().finite().nonnegative().optional(),
  y: z.number().finite().nonnegative().optional(),
  durationMs: z.number().int().min(LONG_PRESS_MIN_DURATION_MS).max(LONG_PRESS_MAX_DURATION_MS).default(LONG_PRESS_DEFAULT_DURATION_MS)
}).strict().refine(value => {
  const hasElementId = value.elementId !== undefined
  const hasSelector = value.selector !== undefined
  const hasCoords = value.x !== undefined || value.y !== undefined
  const bothCoords = value.x !== undefined && value.y !== undefined
  if (hasCoords && !bothCoords) return false
  if (Number(hasElementId) + Number(hasSelector) + Number(bothCoords) !== 1) return false
  if (!hasSelector && value.waitFor !== undefined) return false
  return true
}, { message: 'Provide exactly one of elementId, selector (with optional waitFor), or both x and y coordinates.' })

export const targetJson = { selector: selectorJson, elementId: { type: 'string', minLength: 1 } }
export const oneTargetJson = [{ required: ['selector'], not: { required: ['elementId'] } }, { required: ['elementId'], not: { required: ['selector'] } }]
