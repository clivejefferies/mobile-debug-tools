export interface ActiveLogStreamEntry {
  proc: import('node:child_process').ChildProcess
  file: string
  stream?: import('node:fs').WriteStream
  device?: { platform: 'android' | 'ios'; id: string }
  stopping?: boolean
  closed?: Promise<void>
}

export interface EndedLogStreamEntry {
  status: 'stopped' | 'exited'
  file: string
  device?: { platform: 'android' | 'ios'; id: string }
}

export const activeLogStreams: Map<string, ActiveLogStreamEntry> = new Map()
export const endedLogStreams: Map<string, EndedLogStreamEntry> = new Map()

export function recordEndedLogStream(sessionId: string, entry: EndedLogStreamEntry) {
  endedLogStreams.delete(sessionId)
  endedLogStreams.set(sessionId, entry)
  while (endedLogStreams.size > 100) {
    const oldest = endedLogStreams.keys().next().value
    if (oldest === undefined) break
    endedLogStreams.delete(oldest)
  }
}
