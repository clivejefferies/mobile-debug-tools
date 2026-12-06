import { AsyncLocalStorage } from 'node:async_hooks'
import type { DeviceInfo } from '../types.js'

const deviceContext = new AsyncLocalStorage<DeviceInfo>()
const capturedDeviceContext = new AsyncLocalStorage<{ device?: DeviceInfo }>()

export function activeDeviceContext() { return deviceContext.getStore() }
export function currentResolvedDevice() { return deviceContext.getStore() ?? capturedDeviceContext.getStore()?.device }

export function recordCapturedDevice(device: DeviceInfo) {
  const capture = capturedDeviceContext.getStore()
  if (capture) capture.device = device
}

export function withCapturedDevice<T>(operation: (capture: { device?: DeviceInfo }) => Promise<T>): Promise<T> {
  const capture: { device?: DeviceInfo } = { device: deviceContext.getStore() }
  return capturedDeviceContext.run(capture, () => operation(capture))
}

export function runWithDeviceContext<T>(device: DeviceInfo, operation: () => Promise<T>): Promise<T> {
  recordCapturedDevice(device)
  return deviceContext.run(device, operation)
}

export function isAmbiguousDeviceError(error: unknown) {
  return /Multiple matching devices found/i.test(String(error ?? ''))
}
