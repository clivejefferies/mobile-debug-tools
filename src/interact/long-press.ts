import type { ActionFailureCode, ActionTargetResolved, DeviceInfo, TapElementResponse } from '../types.js'
import type { LongPressCapabilities, LongPressResponse, ResolvedUiElementContext, UiElement } from './model.js'
import type { UiTree } from './observation.js'
import { resolveTap } from './targeting/tap-target.js'
import { buildActionExecutionResult, inferGenericFailure } from '../runtime/action-results.js'

export interface LongPressActionInput {
  elementId?: string
  x?: number
  y?: number
  durationMs: number
  verificationMode?: 'none' | 'light' | 'full'
  timeoutMs?: number
  platform?: 'android' | 'ios'
  deviceId?: string
  freshTree?: UiTree
}

export interface LongPressDeps {
  getResolvedElement(elementId: string, platform?: 'android' | 'ios', deviceId?: string): ResolvedUiElementContext | null
  captureFingerprint(platform: 'android' | 'ios', deviceId?: string, phase?: 'before' | 'after'): Promise<string | null>
  getUITree(platform: 'android' | 'ios', deviceId?: string): Promise<UiTree>
  currentResolved(elements: UiElement[], platform: 'android' | 'ios', deviceId: string | undefined, handle: ResolvedUiElementContext): { el: UiElement; index: number } | null
  targetFromElement(elementId: string, element: UiElement, index: number): ActionTargetResolved
  dispatch(platform: 'android' | 'ios', x: number, y: number, durationMs: number, deviceId?: string, timeoutMs?: number): Promise<LongPressResponse>
}

export type LongPressActionResponse = TapElementResponse & {
  duration_ms: number
  capabilities?: LongPressCapabilities
}

function buildFailure(
  selector: Record<string, unknown> | null,
  resolved: ActionTargetResolved | null,
  failureCode: ActionFailureCode,
  retryable: boolean,
  durationMs: number,
  uiFingerprintBefore: string | null,
  uiFingerprintAfter: string | null = null,
  extra?: { device?: DeviceInfo; capabilities?: LongPressCapabilities; error?: string }
): LongPressActionResponse {
  return {
    ...buildActionExecutionResult({
      actionType: 'long_press',
      device: extra?.device,
      selector,
      resolved,
      success: false,
      uiFingerprintBefore,
      uiFingerprintAfter,
      failure: { failureCode, retryable },
      sourceModule: 'interact'
    }),
    duration_ms: durationMs,
    ...(extra?.capabilities ? { capabilities: extra.capabilities } : {}),
    ...(extra?.error ? { error: extra.error } : {})
  }
}

type ResolvedTarget =
  | { ok: true; platform: 'android' | 'ios'; deviceId?: string; x: number; y: number; resolvedTarget: ActionTargetResolved | null; treeDevice?: DeviceInfo; fingerprintBefore: string | null }
  | { ok: false; response: LongPressActionResponse }

async function resolveLongPressTarget(input: LongPressActionInput, selector: Record<string, unknown>, fullMode: boolean, deps: LongPressDeps): Promise<ResolvedTarget> {
  if (!input.elementId) {
    const platform = input.platform ?? 'android'
    const fingerprintBefore = fullMode ? await deps.captureFingerprint(platform, input.deviceId, 'before') : null
    return { ok: true, platform, deviceId: input.deviceId, x: input.x!, y: input.y!, resolvedTarget: null, fingerprintBefore }
  }
  const stored = deps.getResolvedElement(input.elementId, input.platform, input.deviceId)
  if (!stored) return { ok: false, response: buildFailure(selector, null, 'STALE_REFERENCE', true, input.durationMs, null) }
  const fingerprintBefore = fullMode ? await deps.captureFingerprint(stored.platform, stored.deviceId, 'before') : null
  const tree = input.freshTree ?? await deps.getUITree(stored.platform, stored.deviceId)
  const resolution = resolveTap(tree, stored, {
    current: (elements, platform, deviceId, handle) => deps.currentResolved(elements, platform, deviceId, handle),
    target: (element, index) => deps.targetFromElement(stored.elementId, element, index)
  }, 'long_press')
  if ('failure' in resolution) return { ok: false, response: buildFailure(selector, resolution.target, resolution.failure, true, input.durationMs, fingerprintBefore) }
  return { ok: true, platform: stored.platform, deviceId: stored.deviceId, x: resolution.point.x, y: resolution.point.y, resolvedTarget: resolution.target, treeDevice: tree?.device, fingerprintBefore }
}

/** Execute a bounded long-press gesture for either an element handle or coordinates. */
export async function executeLongPressAction(input: LongPressActionInput, deps: LongPressDeps): Promise<LongPressActionResponse> {
  const fullMode = (input.verificationMode ?? 'full') === 'full'
  const selector: Record<string, unknown> = input.elementId
    ? { elementId: input.elementId, durationMs: input.durationMs }
    : { x: input.x, y: input.y, durationMs: input.durationMs }

  const target = await resolveLongPressTarget(input, selector, fullMode, deps)
  if (!target.ok) return target.response

  const res = await deps.dispatch(target.platform, target.x, target.y, input.durationMs, target.deviceId, input.timeoutMs)
  const device = res.device ?? target.treeDevice
  if (!res.success) {
    if (res.failure_code === 'UNSUPPORTED_PLATFORM') {
      return buildFailure(selector, target.resolvedTarget, 'UNSUPPORTED_PLATFORM', false, input.durationMs, target.fingerprintBefore, null, {
        device, capabilities: res.capabilities, error: res.error
      })
    }
    const fingerprintAfterFailure = fullMode ? await deps.captureFingerprint(target.platform, target.deviceId ?? res.device?.id, 'after') : null
    const inferred = inferGenericFailure(res.error)
    return buildFailure(selector, target.resolvedTarget, res.failure_code ?? inferred.failureCode, res.retryable ?? inferred.retryable, input.durationMs, target.fingerprintBefore, fingerprintAfterFailure, {
      device, capabilities: res.capabilities, error: res.error
    })
  }

  const fingerprintAfter = fullMode ? await deps.captureFingerprint(target.platform, target.deviceId ?? res.device?.id, 'after') : null
  return {
    ...buildActionExecutionResult({
      actionType: 'long_press',
      device,
      selector,
      resolved: target.resolvedTarget,
      success: true,
      uiFingerprintBefore: target.fingerprintBefore,
      uiFingerprintAfter: fingerprintAfter,
      sourceModule: 'interact'
    }),
    duration_ms: res.duration_ms,
    capabilities: res.capabilities
  }
}
