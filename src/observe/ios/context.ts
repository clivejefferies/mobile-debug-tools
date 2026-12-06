import { execCommand } from "../../utils/ios/utils.js"
export const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export let iosExecCommand = execCommand

export function _setIOSExecCommandForTests(fn: typeof execCommand) {
  iosExecCommand = fn
}

export function _resetIOSExecCommandForTests() {
  iosExecCommand = execCommand
}

export interface IOSActiveLogStreamEntry {
  proc: Pick<import('node:child_process').ChildProcess, 'kill'>
  file: string
  stream?: import('node:fs').WriteStream
  device?: { platform: 'android' | 'ios'; id: string }
  stopping?: boolean
  closed?: Promise<void>
}

export interface IOSEndedLogStreamEntry {
  status: 'stopped' | 'exited'
  file: string
  device?: { platform: 'android' | 'ios'; id: string }
}

export const iosActiveLogStreams: Map<string, IOSActiveLogStreamEntry> = new Map()
export const iosEndedLogStreams: Map<string, IOSEndedLogStreamEntry> = new Map()
export const ownedIOSLogFiles: Set<string> = new Set()
const iosSessionQueues: Map<string, Promise<unknown>> = new Map()
let iosLogStreamsClosing = false

export function isIOSLogStreamsClosing() { return iosLogStreamsClosing }
export function markIOSLogStreamsClosing() { iosLogStreamsClosing = true }

export function serializeIOSLogSession<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
  const prev = iosSessionQueues.get(sessionId) ?? Promise.resolve()
  const next = prev.then(operation)
  const tracked = next.then(() => undefined, () => undefined)
  iosSessionQueues.set(sessionId, tracked)
  void tracked.finally(() => {
    if (iosSessionQueues.get(sessionId) === tracked) iosSessionQueues.delete(sessionId)
  })
  return next
}

export async function drainIOSLogSessionQueues() {
  while (iosSessionQueues.size > 0) {
    await Promise.allSettled([...iosSessionQueues.values()])
  }
}

export function recordEndedIOSLogStream(sessionId: string, entry: IOSEndedLogStreamEntry) {
  iosEndedLogStreams.delete(sessionId)
  iosEndedLogStreams.set(sessionId, entry)
  while (iosEndedLogStreams.size > 100) {
    const oldest = iosEndedLogStreams.keys().next().value
    if (oldest === undefined) break
    iosEndedLogStreams.delete(oldest)
  }
}

export function _setIOSActiveLogStream(sessionId: string, file: string, device?: { platform: 'android' | 'ios'; id: string }) {
  iosEndedLogStreams.delete(sessionId)
  iosActiveLogStreams.set(sessionId, { proc: { kill: () => false }, file, device })
}

export function _clearIOSActiveLogStream(sessionId: string) {
  iosActiveLogStreams.delete(sessionId)
  iosEndedLogStreams.delete(sessionId)
}
