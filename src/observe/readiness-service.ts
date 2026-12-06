import { unknownDeviceReadiness, observeDeviceReadiness } from './device-readiness.js'
import { pausedReadiness } from '../debugger/guard.js'
import type { DeviceInfo } from '../types.js'
import { isAmbiguousDeviceError, resolveTargetDevice, withResolvedDevice } from '../utils/resolve-device.js'
import { hasExpiredOperationBudget, isBudgetExpired, remainingBudget, rethrowBudgetExpired, runWithBudget } from '../utils/operation-budget.js'
import { ToolsObserve } from './index.js'
import { isDeviceUnavailable, ReadinessTracker, withReadinessTracker } from './readiness.js'

type Target = { platform?: 'android' | 'ios'; deviceId?: string }
function budgetExpired(error: unknown) { return isBudgetExpired(error) }
async function resolve(target: Target) {
  if (target.platform) return resolveTargetDevice({ ...target, platform: target.platform })
  try { return await resolveTargetDevice({ ...target, platform: 'android' }) }
  catch (error) {
    rethrowBudgetExpired(error)
    if (isAmbiguousDeviceError(error)) throw error
    return resolveTargetDevice({ ...target, platform: 'ios' })
  }
}
export async function readinessDelay(ms: number) {
  await new Promise(resolve => setTimeout(resolve, Math.min(ms, remainingBudget(ms))))
  remainingBudget()
}

function observationComplete(tracker: ReadinessTracker, wait: boolean, count: number) {
  return tracker.ready || (!wait && (tracker.summary.state === 'loading' || count === 2))
}

export async function getAppReadiness(args: Target & { timeoutMs?: number; stabilityMs?: number; pollIntervalMs?: number }, wait = false) {
  const started = performance.now()
  let device: DeviceInfo | null = null
  let tracker = new ReadinessTracker(args.platform ?? 'android', args.deviceId ?? '')
  tracker.deviceReadiness = unknownDeviceReadiness('DEVICE_TARGET_UNAVAILABLE')
  let failureCode: string | undefined
  let debugPause: ReturnType<typeof pausedReadiness> = null
  await runWithBudget(args.timeoutMs ?? (wait ? 30000 : 15000), async () => {
    try {
      device = await resolve(args)
      remainingBudget()
      tracker = new ReadinessTracker(device.platform, device.id, args.stabilityMs ?? 500)
      await withResolvedDevice(device, async () => {
        let count = 0
        while (wait || count < 2) {
          remainingBudget()
          debugPause = pausedReadiness(device!.id, device!.platform)
          if (debugPause) { tracker.deviceReadiness = await observeDeviceReadiness(device); failureCode = wait ? 'DEBUGGER_PAUSED' : undefined; return }
          await tracker.observeDevice()
          if (tracker.deviceReadiness.input_ready === false) {
            if (!wait) return
            await readinessDelay(args.pollIntervalMs ?? 500)
            continue
          }
          const captureStarted = Date.now()
          try {
            const tree = await ToolsObserve.getUITreeHandler({ platform: device!.platform as 'android' | 'ios', deviceId: device!.id })
            remainingBudget()
            tracker.observe(tree, captureStarted)
            if (isDeviceUnavailable(tree?.error)) { failureCode = 'DEVICE_UNAVAILABLE'; return }
          } catch (error) {
            if (/ACTION_TIMEOUT/.test(String(error))) throw error
            tracker.unavailable()
            if (isDeviceUnavailable(error)) { failureCode = 'DEVICE_UNAVAILABLE'; return }
          }
          count++
          if (observationComplete(tracker, wait, count)) return
          await readinessDelay(wait ? args.pollIntervalMs ?? 500 : args.stabilityMs ?? 500)
        }
      })
    } catch (error) {
      if (isAmbiguousDeviceError(error)) throw error
      const expired = budgetExpired(error)
      if (expired) tracker.deadline()
      else tracker.unavailable()
      failureCode = !expired && (!device || isDeviceUnavailable(error)) ? 'DEVICE_UNAVAILABLE' : wait ? 'READINESS_TIMEOUT' : 'READINESS_UNAVAILABLE'
    }
  })
  if (debugPause) return { success: !wait, device, readiness: debugPause, device_readiness: tracker.deviceReadiness, elapsed_ms: performance.now() - started, ...(wait ? { failure_code: 'DEBUGGER_PAUSED' } : {}) }
  const state = tracker.summary.state
  const success = !failureCode && (wait ? tracker.ready : state !== 'unknown' || tracker.deviceReadiness.input_ready === false)
  return {
    success, device, readiness: tracker.summary, device_readiness: tracker.deviceReadiness, elapsed_ms: performance.now() - started,
    ...(!success ? { failure_code: failureCode ?? (wait ? 'READINESS_TIMEOUT' : 'READINESS_UNAVAILABLE') } : {})
  }
}

export async function withReadyWait<T extends object | undefined, F extends object>(target: Target, timeoutMs: number, operation: (device: DeviceInfo) => Promise<T>, failure: (code: string, elapsedMs: number, samples: number) => F) {
  const started = performance.now()
  let tracker = new ReadinessTracker(target.platform ?? 'android', target.deviceId ?? '')
  tracker.deviceReadiness = unknownDeviceReadiness('DEVICE_TARGET_UNAVAILABLE')
  let resolvedDevice: DeviceInfo | null = null
  return runWithBudget(timeoutMs, async () => {
    try {
      const device = await resolve(target)
      resolvedDevice = device
      remainingBudget()
      tracker = new ReadinessTracker(device.platform, device.id)
      const result = await withResolvedDevice(device, () => withReadinessTracker(tracker, () => operation(device)))
      try { remainingBudget() } catch (error) {
        if (hasExpiredOperationBudget()) rethrowBudgetExpired(error)
        const alreadyFailed = result && (('status' in result && result.status !== 'success') || ('success' in result && result.success === false))
        return { ...(resolvedDevice ? { device: resolvedDevice } : {}), ...(alreadyFailed ? result : failure('TIMEOUT', performance.now() - started, tracker.summary.sample_count)), readiness: tracker.deadline(), device_readiness: tracker.deviceReadiness }
      }
      return { ...(resolvedDevice ? { device: resolvedDevice } : {}), ...result, readiness: tracker.summary, device_readiness: tracker.deviceReadiness }
    } catch (error) {
      if (isAmbiguousDeviceError(error)) throw error
      const expired = budgetExpired(error)
      if (expired && hasExpiredOperationBudget()) rethrowBudgetExpired(error)
      if (expired) tracker.deadline()
      else tracker.unavailable()
      return { ...(resolvedDevice ? { device: resolvedDevice } : {}), ...failure(!expired && (!resolvedDevice || isDeviceUnavailable(error)) ? 'DEVICE_UNAVAILABLE' : 'TIMEOUT', performance.now() - started, tracker.summary.sample_count), readiness: tracker.summary, device_readiness: tracker.deviceReadiness }
    }
  }, 'wait_handler')
}
