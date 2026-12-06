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
