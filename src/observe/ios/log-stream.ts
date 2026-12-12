import type { LogStreamStatus, StreamLogEntry } from '../logs/model.js'
import { captureEvidence } from '../evidence.js'
import { once } from 'node:events'
import { finished } from 'node:stream/promises'
import { createPrivateLogFiles } from '../logs/private-files.js'
import { spawn } from "child_process"
import { getXcrunCmd } from "../../utils/ios/utils.js"
import { createWriteStream, promises as fsPromises } from 'fs'
import { parseLogLine } from '../../utils/android/utils.js'
import {
  drainIOSLogSessionQueues,
  iosActiveLogStreams,
  iosEndedLogStreams,
  isIOSLogStreamsClosing,
  markIOSLogStreamsClosing,
  ownedIOSLogFiles,
  recordEndedIOSLogStream,
  serializeIOSLogSession,
  type IOSActiveLogStreamEntry
} from './context.js'

const privateFiles = createPrivateLogFiles('ios')

async function terminateIOSStreamProcess(entry: IOSActiveLogStreamEntry) {
  entry.stopping = true
  try { entry.proc.kill('SIGTERM') } catch { /* ignore */ }
  if (entry.closed) {
    const settled = await Promise.race([entry.closed.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 500))])
    if (!settled) {
      try { entry.proc.kill('SIGKILL') } catch { /* ignore */ }
      await Promise.race([entry.closed, new Promise<void>(resolve => setTimeout(resolve, 500))])
    }
  }
  entry.stream?.end()
  if (entry.stream) await finished(entry.stream, { cleanup: true }).catch(() => undefined)
}

async function openTruncatedIOSStream(file: string): Promise<import('node:fs').WriteStream> {
  const stream = createWriteStream(file, { flags: 'w' })
  await new Promise<void>((resolve, reject) => {
    const onOpen = () => { stream.off('error', onError); resolve() }
    const onError = (err: Error) => { stream.off('open', onOpen); reject(err) }
    stream.once('open', onOpen)
    stream.once('error', onError)
  })
  stream.on('error', error => console.error('Log stream file write failed:', error))
  return stream
}

async function discardStreamFile(stream: import('node:fs').WriteStream, file: string) {
  stream.end()
  await finished(stream, { cleanup: true }).catch(() => undefined)
  await fsPromises.unlink(file).then(() => ownedIOSLogFiles.delete(file), () => undefined)
}

export async function startLogStream(bundleId: string, deviceId: string = 'booted', sessionId: string = 'default'): Promise<{ success: boolean; stream_started?: boolean; stream_status?: 'active'; error?: string }> {
  return serializeIOSLogSession(sessionId, async () => {
    if (isIOSLogStreamsClosing()) return { success: false, error: 'server_shutting_down' }
    try {
      const simple = bundleId.split('.').pop() || bundleId
      const predicate = `process == "${simple}" or process == "${bundleId}" or subsystem contains "${bundleId}"`

      const existing = iosActiveLogStreams.get(sessionId)
      if (existing) {
        await terminateIOSStreamProcess(existing)
        if (iosActiveLogStreams.get(sessionId) === existing) iosActiveLogStreams.delete(sessionId)
      }
      if (isIOSLogStreamsClosing()) return { success: false, error: 'server_shutting_down' }
      const file = privateFiles.allocate()
      const stream = await openTruncatedIOSStream(file)
      ownedIOSLogFiles.add(file)
      if (isIOSLogStreamsClosing()) {
        await discardStreamFile(stream, file)
        return { success: false, error: 'server_shutting_down' }
      }

      const args = ['simctl', 'spawn', deviceId, 'log', 'stream', '--style', 'syslog', '--predicate', predicate]
      let proc
      try {
        proc = spawn(getXcrunCmd(), args)
      } catch {
        await discardStreamFile(stream, file)
        return { success: false, error: 'log_stream_start_failed' }
      }
      const device = { platform: 'ios' as const, id: deviceId ?? '' }
      const entry: IOSActiveLogStreamEntry = { proc, file, stream, device, stopping: false }

      proc.stdout.on('data', (chunk) => {
        const lines = chunk.toString().split(/\r?\n/).filter(Boolean)
        for (const l of lines) stream.write(JSON.stringify(parseLogLine(l)) + '\n')
      })

      proc.stderr.on('data', (chunk) => {
        const lines = chunk.toString().split(/\r?\n/).filter(Boolean)
        for (const l of lines) stream.write(JSON.stringify({ timestamp: '', level: 'E', tag: 'xcrun', message: l }) + '\n')
      })

      entry.closed = new Promise<void>(resolve => {
        proc.once('close', () => {
          stream.end()
          if (iosActiveLogStreams.get(sessionId)?.proc === proc) {
            iosActiveLogStreams.delete(sessionId)
            recordEndedIOSLogStream(sessionId, { status: entry.stopping ? 'stopped' : 'exited', file, device })
          }
          resolve()
        })
        proc.once('error', () => resolve())
      })

      const launched = await once(proc, 'spawn').then(() => true, () => false)
      if (!launched || isIOSLogStreamsClosing()) {
        await terminateIOSStreamProcess(entry)
        await discardStreamFile(stream, file)
        return { success: false, error: launched ? 'server_shutting_down' : 'log_stream_start_failed' }
      }

      const previous = iosEndedLogStreams.get(sessionId)
      iosEndedLogStreams.delete(sessionId)
      iosActiveLogStreams.set(sessionId, entry)
      if (previous) {
        await fsPromises.unlink(previous.file).then(() => ownedIOSLogFiles.delete(previous.file), () => undefined)
      }
      if (iosActiveLogStreams.get(sessionId) !== entry) return { success: false, error: 'log_stream_start_failed' }
      return { success: true, stream_started: true, stream_status: 'active' }
    } catch {
      return { success: false, error: 'log_stream_start_failed' }
    }
  })
}

export async function stopLogStream(sessionId: string = 'default'): Promise<{ success: boolean; stopped: boolean; stream_status: 'stopped' | 'not_found' }> {
  return serializeIOSLogSession(sessionId, async () => {
    const entry = iosActiveLogStreams.get(sessionId)
    if (!entry) {
      const ended = iosEndedLogStreams.get(sessionId)
      return { success: true, stopped: false, stream_status: ended ? 'stopped' : 'not_found' }
    }
    await terminateIOSStreamProcess(entry)
    if (iosActiveLogStreams.get(sessionId) === entry) iosActiveLogStreams.delete(sessionId)
    recordEndedIOSLogStream(sessionId, { status: 'stopped', file: entry.file, device: entry.device })
    return { success: true, stopped: true, stream_status: 'stopped' }
  })
}

export async function shutdownIOSLogStreams(options: { finalExit?: boolean } = {}) {
  if (options.finalExit) {
    markIOSLogStreamsClosing()
    await Promise.all([...iosActiveLogStreams.values()].map(terminateIOSStreamProcess))
  }
  await drainIOSLogSessionQueues()
  const files = new Set<string>(ownedIOSLogFiles)
  ownedIOSLogFiles.clear()
  const active = [...iosActiveLogStreams.entries()]
  iosActiveLogStreams.clear()
  for (const [, entry] of active) {
    files.add(entry.file)
    await terminateIOSStreamProcess(entry)
  }
  for (const [, ended] of iosEndedLogStreams) files.add(ended.file)
  iosEndedLogStreams.clear()
  await Promise.all([...files].map(file => fsPromises.unlink(file).catch(() => undefined)))
  await privateFiles.cleanup()
}

export async function readLogStream(sessionId: string = 'default', limit: number = 100, since?: string) {
  const device = iosActiveLogStreams.get(sessionId)?.device ?? iosEndedLogStreams.get(sessionId)?.device ?? null
  return captureEvidence('logs', device, () => collectReadLogStream(sessionId, limit, since))
}

function parseSinceMillis(since?: string): number | null {
  if (!since) return null
  if (/^\d+$/.test(since)) return Number(since)
  const parsed = new Date(since)
  return isNaN(parsed.getTime()) ? null : parsed.getTime()
}

export async function collectReadLogStream(sessionId: string = 'default', limit: number = 100, since?: string): Promise<{ entries: StreamLogEntry[], stream_status: LogStreamStatus, device?: { platform: 'android' | 'ios'; id: string }, crash_summary?: { crash_detected: boolean, exception?: string, sample?: string } }> {
  const active = iosActiveLogStreams.get(sessionId)
  const ended = iosEndedLogStreams.get(sessionId)
  if (!active && !ended) return { entries: [], stream_status: 'not_found' }
  const file = active?.file ?? ended!.file
  const device = active?.device ?? ended?.device
  const stream_status: LogStreamStatus = active ? 'active' : ended!.status
  const base = { ...(device ? { device } : {}), stream_status }

  try {
    const data = await fsPromises.readFile(file, 'utf8').catch(() => '')
    if (!data) return { ...base, entries: [], crash_summary: { crash_detected: false } }
    const parsed = data.split(/\r?\n/).filter(Boolean).map(line => {
      try { return JSON.parse(line) as StreamLogEntry }
      catch { return { message: line, _iso: null, crash: false } }
    })
    const sinceMs = parseSinceMillis(since)
    const filtered = sinceMs !== null ? parsed.filter(p => p._iso && (new Date(p._iso).getTime() >= sinceMs)) : parsed
    const entries = filtered.slice(-Math.max(0, limit))
    const crashEntry = entries.find(e => e.crash)
    const crash_summary = crashEntry ? { crash_detected: true, exception: crashEntry.exception, sample: crashEntry.message } : { crash_detected: false }
    return { ...base, entries, crash_summary }
  } catch {
    return { ...base, entries: [], crash_summary: { crash_detected: false } }
  }
}
