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
export const ownedAndroidLogFiles: Set<string> = new Set()
const sessionQueues: Map<string, Promise<unknown>> = new Map()
let androidLogStreamsClosing = false

export function isAndroidLogStreamsClosing() { return androidLogStreamsClosing }
export function markAndroidLogStreamsClosing() { androidLogStreamsClosing = true }

export function serializeAndroidLogSession<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
  const prev = sessionQueues.get(sessionId) ?? Promise.resolve()
  const next = prev.then(operation)
  const tracked = next.then(() => undefined, () => undefined)
  sessionQueues.set(sessionId, tracked)
  void tracked.finally(() => {
    if (sessionQueues.get(sessionId) === tracked) sessionQueues.delete(sessionId)
  })
  return next
}

export async function drainAndroidLogSessionQueues() {
  while (sessionQueues.size > 0) {
    await Promise.allSettled([...sessionQueues.values()])
  }
}

export function recordEndedLogStream(sessionId: string, entry: EndedLogStreamEntry) {
  endedLogStreams.delete(sessionId)
  endedLogStreams.set(sessionId, entry)
  while (endedLogStreams.size > 100) {
    const oldest = endedLogStreams.keys().next().value
    if (oldest === undefined) break
    endedLogStreams.delete(oldest)
  }
}
