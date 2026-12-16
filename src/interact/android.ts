import { evidenceDispatch } from '../observe/evidence.js'
import { beforeInputDispatch } from './conditional-action.js'
import { markDispatchStarted } from '../utils/operation-budget.js'
import { TapResponse, SwipeResponse, TypeTextResponse, PressBackResponse } from "../types.js"
import type { LongPressResponse, LongPressCapabilities } from "./model.js"
import { execAdb, getAndroidDeviceMetadata, getDeviceInfo } from "../utils/android/utils.js"
import { AndroidObserve } from "../observe/index.js"
import { scrollToElementShared } from "../utils/ui/index.js"


export class AndroidInteract {
  private observe = new AndroidObserve();

  async tap(x: number, y: number, deviceId?: string, timeoutMs?: number): Promise<TapResponse> {
    const metadata = await getAndroidDeviceMetadata("", deviceId)
    const deviceInfo = getDeviceInfo(deviceId || 'default', metadata)

    try {
      await beforeInputDispatch('android', deviceInfo.id)
      markDispatchStarted()
      await evidenceDispatch({ platform: 'android', id: deviceInfo.id }, () => execAdb(['shell', 'input', 'tap', x.toString(), y.toString()], deviceId, { timeout: timeoutMs }))
      return { device: deviceInfo, success: true, x, y }
    } catch (e) {
      return { device: deviceInfo, success: false, x, y, error: e instanceof Error ? e.message : String(e) }
    }
  }

  async swipe(x1: number, y1: number, x2: number, y2: number, duration: number, deviceId?: string, timeoutMs?: number): Promise<SwipeResponse> {
    const metadata = await getAndroidDeviceMetadata("", deviceId)
    const deviceInfo = getDeviceInfo(deviceId || 'default', metadata)

    try {
      await beforeInputDispatch('android', deviceInfo.id)
      markDispatchStarted()
      await evidenceDispatch({ platform: 'android', id: deviceInfo.id }, () => execAdb(['shell', 'input', 'swipe', x1.toString(), y1.toString(), x2.toString(), y2.toString(), duration.toString()], deviceId, { timeout: timeoutMs }))
      return { device: deviceInfo, success: true, start: [x1, y1], end: [x2, y2], duration }
    } catch (e) {
      return { device: deviceInfo, success: false, start: [x1, y1], end: [x2, y2], duration, error: e instanceof Error ? e.message : String(e) }
    }
  }

  /** Dispatch a bounded long-press gesture on Android via same-coordinate `input swipe`. */
  async longPress(x: number, y: number, durationMs: number, deviceId?: string, timeoutMs?: number): Promise<LongPressResponse> {
    const metadata = await getAndroidDeviceMetadata("", deviceId)
    const deviceInfo = getDeviceInfo(deviceId || 'default', metadata)
    const capabilities: LongPressCapabilities = {
      supported: true,
      platform: 'android',
      target_kind: deviceInfo.simulator ? 'emulator' : 'physical'
    }

    try {
      await beforeInputDispatch('android', deviceInfo.id)
      markDispatchStarted()
      await evidenceDispatch({ platform: 'android', id: deviceInfo.id }, () =>
        execAdb(['shell', 'input', 'swipe', x.toString(), y.toString(), x.toString(), y.toString(), durationMs.toString()], deviceId, { timeout: timeoutMs })
      )
      return { device: deviceInfo, success: true, x, y, duration_ms: durationMs, capabilities }
    } catch (e) {
      return { device: deviceInfo, success: false, x, y, duration_ms: durationMs, capabilities, error: e instanceof Error ? e.message : String(e) }
    }
  }

  async typeText(text: string, deviceId?: string, timeoutMs?: number): Promise<TypeTextResponse> {
    const metadata = await getAndroidDeviceMetadata("", deviceId)
    const deviceInfo = getDeviceInfo(deviceId || 'default', metadata)

    try {
      // Encode spaces as %s to ensure proper input handling by adb shell input text
      const encodedText = text.replace(/\s/g, '%s')
      // Note: 'input text' might fail with some characters or if keyboard isn't ready, but it's the standard ADB way.
      await beforeInputDispatch('android', deviceInfo.id)
      markDispatchStarted()
      await evidenceDispatch({ platform: 'android', id: deviceInfo.id }, () => execAdb(['shell', 'input', 'text', encodedText], deviceId, { timeout: timeoutMs }))
      return { device: deviceInfo, success: true, text }
    } catch (e) {
      return { device: deviceInfo, success: false, text, error: e instanceof Error ? e.message : String(e) }
    }
  }

  async pressBack(deviceId?: string, timeoutMs?: number): Promise<PressBackResponse> {
    const metadata = await getAndroidDeviceMetadata("", deviceId)
    const deviceInfo = getDeviceInfo(deviceId || 'default', metadata)

    try {
      await beforeInputDispatch('android', deviceInfo.id)
      markDispatchStarted()
      await evidenceDispatch({ platform: 'android', id: deviceInfo.id }, () => execAdb(['shell', 'input', 'keyevent', '4'], deviceId, { timeout: timeoutMs }))
      return { device: deviceInfo, success: true }
    } catch (e) {
      return { device: deviceInfo, success: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  async scrollToElement(selector: { text?: string, resourceId?: string, contentDesc?: string, className?: string }, direction: 'down' | 'up' = 'down', maxScrolls = 10, scrollAmount = 0.7, deviceId?: string) {
    return await scrollToElementShared({
      selector,
      direction,
      maxScrolls,
      scrollAmount,
      deviceId,
      fetchTree: async () => await this.observe.getUITree(deviceId),
      swipe: async (x1: number, y1: number, x2: number, y2: number, duration: number, devId?: string) => await this.swipe(x1, y1, x2, y2, duration, devId)
    })
  }

}
