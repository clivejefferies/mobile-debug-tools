import { evidenceDispatch } from '../observe/evidence.js'
import { beforeInputDispatch } from './conditional-action.js'
import { remainingBudget, markDispatchStarted } from '../utils/operation-budget.js'
import { spawn } from "child_process"
import { TapResponse, SwipeResponse } from "../types.js"
import type { LongPressResponse, LongPressCapabilities } from "./model.js"
import { findPhysicalIOSDevice, getIOSDeviceMetadata, getIdbCmd, isIDBInstalled, listIOSDevices } from "../utils/ios/utils.js"
import { iOSObserve } from "../observe/index.js"
import { scrollToElementShared } from "../utils/ui/index.js"

export class iOSInteract {
  private observe = new iOSObserve();

  async tap(x: number, y: number, deviceId: string = "booted"): Promise<TapResponse> {
    const device = await getIOSDeviceMetadata(deviceId)
    
    // Use shared helper to detect idb
    const idbExists = await isIDBInstalled();

    if (!idbExists) {
        return {
            device,
            success: false,
            x,
            y,
            error: "iOS tap requires 'idb' (iOS Device Bridge)."
        }
    }

    try {
      const targetUdid = (device.id && device.id !== 'booted') ? device.id : undefined;
      const args = ['ui', 'tap', x.toString(), y.toString()];
      if (targetUdid) {
        args.push('--udid', targetUdid);
      }

      await beforeInputDispatch('ios', device.id)
      const timeout = remainingBudget() || undefined
      markDispatchStarted()
      await evidenceDispatch({ platform: 'ios', id: device.id }, () => new Promise<void>((resolve, reject) => {
        const proc = spawn(getIdbCmd(), args, { timeout });
        let stderr = '';
        proc.stderr.on('data', d => stderr += d.toString());
        proc.on('close', code => {
            if (code === 0) resolve();
            else reject(new Error(`idb ui tap failed: ${stderr}`));
        });
        proc.on('error', err => reject(err));
      }));

      return { device, success: true, x, y };
    } catch (e) {
      return { device, success: false, x, y, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async swipe(x1: number, y1: number, x2: number, y2: number, duration: number, deviceId: string = "booted"): Promise<SwipeResponse> {
    const device = await getIOSDeviceMetadata(deviceId);
    // Use shared helper to detect idb
    const idbExists = await isIDBInstalled();

    if (!idbExists) {
      return {
        device,
        success: false,
        start: [x1, y1],
        end: [x2, y2],
        duration,
        error: "iOS swipe requires 'idb' (iOS Device Bridge)."
      }
    }

    try {
      const targetUdid = (device.id && device.id !== 'booted') ? device.id : undefined;
      // idb 'ui swipe' does not accept a duration parameter; use coordinates only
      const args: string[] = ['ui', 'swipe', x1.toString(), y1.toString(), x2.toString(), y2.toString()];
      if (targetUdid) {
        args.push('--udid', targetUdid);
      }

      await beforeInputDispatch('ios', device.id)
      const timeout = remainingBudget() || undefined
      markDispatchStarted()
      await evidenceDispatch({ platform: 'ios', id: device.id }, () => new Promise<void>((resolve, reject) => {
        const proc = spawn(getIdbCmd(), args, { timeout });
        let stderr = '';
        proc.stderr.on('data', d => stderr += d.toString());
        proc.on('close', code => {
          if (code === 0) resolve();
          else reject(new Error(`idb ui swipe failed: ${stderr}`));
        });
        proc.on('error', err => reject(err));
      }));

      return { device, success: true, start: [x1, y1], end: [x2, y2], duration };
    } catch (e) {
      return { device, success: false, start: [x1, y1], end: [x2, y2], duration, error: e instanceof Error ? e.message : String(e) };
    }
  }

  private async resolveLongPressDevice(deviceId: string): Promise<import('../types.js').DeviceInfo> {
    const device = await getIOSDeviceMetadata(deviceId);
    if (!deviceId || deviceId === 'booted') return device;
    const sims = await listIOSDevices();
    if (sims.some(d => d.id === deviceId)) return device;
    return (await findPhysicalIOSDevice(deviceId)) ?? device;
  }

  /** Dispatch a bounded long-press gesture on iOS simulators via `idb ui tap --duration`. */
  async longPress(x: number, y: number, durationMs: number, deviceId: string = "booted"): Promise<LongPressResponse> {
    const device = await this.resolveLongPressDevice(deviceId);
    if (!device.simulator) {
      const reason = 'iOS long press is supported on simulators only; physical iOS devices are unsupported by idb.';
      return {
        device,
        success: false,
        x,
        y,
        duration_ms: durationMs,
        capabilities: { supported: false, platform: 'ios', target_kind: 'physical', reason },
        failure_code: 'UNSUPPORTED_PLATFORM',
        retryable: false,
        error: reason
      };
    }

    const idbExists = await isIDBInstalled();
    if (!idbExists) {
      const reason = "iOS long press requires 'idb' (iOS Device Bridge).";
      return {
        device,
        success: false,
        x,
        y,
        duration_ms: durationMs,
        capabilities: { supported: false, platform: 'ios', target_kind: 'simulator', reason },
        failure_code: 'UNSUPPORTED_PLATFORM',
        retryable: false,
        error: reason
      };
    }

    const capabilities: LongPressCapabilities = { supported: true, platform: 'ios', target_kind: 'simulator' };
    let timedOut = false;
    try {
      const targetUdid = (device.id && device.id !== 'booted') ? device.id : undefined;
      const durationSec = (durationMs / 1000).toFixed(3).replace(/\.?0+$/, '');
      const args = ['ui', 'tap', x.toString(), y.toString(), '--duration', durationSec];
      if (targetUdid) args.push('--udid', targetUdid);

      await beforeInputDispatch('ios', device.id);
      const timeout = remainingBudget() || undefined;
      markDispatchStarted();
      await evidenceDispatch({ platform: 'ios', id: device.id }, () => new Promise<void>((resolve, reject) => {
        const proc = spawn(getIdbCmd(), args, { timeout, killSignal: 'SIGKILL' });
        let stderr = '';
        proc.stderr.on('data', d => stderr += d.toString());
        proc.on('close', (code, signal) => {
          if (code === 0) resolve();
          else if (signal) {
            timedOut = true;
            reject(new Error(`idb ui tap --duration timed out (${signal})`));
          }
          else reject(new Error(`idb ui tap --duration failed: ${stderr}`));
        });
        proc.on('error', err => reject(err));
      }));

      return { device, success: true, x, y, duration_ms: durationMs, capabilities };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      if (timedOut || /timeout|timed out/i.test(error)) {
        return { device, success: false, x, y, duration_ms: durationMs, capabilities, failure_code: 'ACTION_TIMEOUT', retryable: false, error };
      }
      if (/SimulatorKit is required for HID interactions/i.test(error)) {
        const reason = 'iOS simulator HID input is unavailable because idb could not load SimulatorKit.framework.';
        return {
          device,
          success: false,
          x,
          y,
          duration_ms: durationMs,
          capabilities: { supported: false, platform: 'ios', target_kind: 'simulator', reason },
          failure_code: 'UNSUPPORTED_PLATFORM',
          retryable: false,
          error
        };
      }
      return { device, success: false, x, y, duration_ms: durationMs, capabilities, error };
    }
  }

  async scrollToElement(selector: { text?: string, resourceId?: string, contentDesc?: string, className?: string }, direction: 'down' | 'up' = 'down', maxScrolls = 10, scrollAmount = 0.7, deviceId: string = 'booted') {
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

