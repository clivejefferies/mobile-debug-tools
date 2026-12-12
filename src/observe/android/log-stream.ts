import type { LogStreamStatus, StreamLogEntry } from '../logs/model.js'
import { once } from 'node:events'
import { finished } from 'node:stream/promises'
import { createPrivateLogFiles } from '../logs/private-files.js'
import { spawn } from "child_process"
import { getAdbCmd, execAdb, parseLogLine } from "../../utils/android/utils.js"
import { createWriteStream, promises as fsPromises } from "fs"
import path from "path"
import {
  activeLogStreams,
  drainAndroidLogSessionQueues,
  endedLogStreams,
  isAndroidLogStreamsClosing,
  markAndroidLogStreamsClosing,
  ownedAndroidLogFiles,
  recordEndedLogStream,
  serializeAndroidLogSession,
  type ActiveLogStreamEntry
} from './context.js'

const privateFiles = createPrivateLogFiles('android')

async function terminateStreamProcess(entry: ActiveLogStreamEntry) {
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

async function openTruncatedStream(file: string): Promise<import('node:fs').WriteStream> {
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
  await fsPromises.unlink(file).then(() => ownedAndroidLogFiles.delete(file), () => undefined)
}

export async function startLogStream(packageName: string, level: 'error' | 'warn' | 'info' | 'debug' = 'error', deviceId?: string, sessionId: string = 'default') {
  return serializeAndroidLogSession(sessionId, async () => {
    if (isAndroidLogStreamsClosing()) return { success: false, error: 'server_shutting_down' }
    try {
      const pidOutput = await execAdb(['shell', 'pidof', packageName], deviceId).catch(() => '')
      const pid = (pidOutput || '').trim()
      if (!pid) return { success: false, error: 'app_not_running' }
      if (isAndroidLogStreamsClosing()) return { success: false, error: 'server_shutting_down' }

      const levelMap: Record<string, string> = { error: '*:E', warn: '*:W', info: '*:I', debug: '*:D' }
      const filter = levelMap[level] || levelMap['error']

      const existing = activeLogStreams.get(sessionId)
      if (existing) {
        await terminateStreamProcess(existing)
        if (activeLogStreams.get(sessionId) === existing) activeLogStreams.delete(sessionId)
      }
      if (isAndroidLogStreamsClosing()) return { success: false, error: 'server_shutting_down' }
      const file = privateFiles.allocate()
      const stream = await openTruncatedStream(file)
      ownedAndroidLogFiles.add(file)
      if (isAndroidLogStreamsClosing()) {
        await discardStreamFile(stream, file)
        return { success: false, error: 'server_shutting_down' }
      }

      const args = [...(deviceId ? ['-s', deviceId] : []), 'logcat', `--pid=${pid}`, filter]
      let proc
      try {
        proc = spawn(getAdbCmd(), args)
      } catch {
        await discardStreamFile(stream, file)
        return { success: false, error: 'log_stream_start_failed' }
      }
      const device = { platform: 'android' as const, id: deviceId ?? '' }
      const entry: ActiveLogStreamEntry = { proc, file, stream, device, stopping: false }

      proc.stdout.on('data', (chunk) => {
        const lines = chunk.toString().split(/\r?\n/).filter(Boolean)
        for (const l of lines) stream.write(JSON.stringify(parseLogLine(l)) + '\n')
      })

      proc.stderr.on('data', (chunk) => {
        const lines = chunk.toString().split(/\r?\n/).filter(Boolean)
        for (const l of lines) stream.write(JSON.stringify({ timestamp: '', level: 'E', tag: 'adb', message: l }) + '\n')
      })

      entry.closed = new Promise<void>(resolve => {
        proc.once('close', () => {
          stream.end()
          if (activeLogStreams.get(sessionId)?.proc === proc) {
            activeLogStreams.delete(sessionId)
            recordEndedLogStream(sessionId, { status: entry.stopping ? 'stopped' : 'exited', file, device })
          }
          resolve()
        })
        proc.once('error', () => resolve())
      })

      const launched = await once(proc, 'spawn').then(() => true, () => false)
      if (!launched || isAndroidLogStreamsClosing()) {
        await terminateStreamProcess(entry)
        await discardStreamFile(stream, file)
        return { success: false, error: launched ? 'server_shutting_down' : 'log_stream_start_failed' }
      }

      const previous = endedLogStreams.get(sessionId)
      endedLogStreams.delete(sessionId)
      activeLogStreams.set(sessionId, entry)
      if (previous) {
        await fsPromises.unlink(previous.file).then(() => ownedAndroidLogFiles.delete(previous.file), () => undefined)
      }
      if (activeLogStreams.get(sessionId) !== entry) return { success: false, error: 'log_stream_start_failed' }
      return { success: true, stream_started: true, stream_status: 'active' as const }
    } catch (e) {
      return { success: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
}

export async function stopLogStream(sessionId: string = 'default') {
  return serializeAndroidLogSession(sessionId, async () => {
    const entry = activeLogStreams.get(sessionId)
    if (!entry) {
      const ended = endedLogStreams.get(sessionId)
      return { success: true, stopped: false, stream_status: (ended ? 'stopped' : 'not_found') as 'stopped' | 'not_found' }
    }
    await terminateStreamProcess(entry)
    if (activeLogStreams.get(sessionId) === entry) activeLogStreams.delete(sessionId)
    recordEndedLogStream(sessionId, { status: 'stopped', file: entry.file, device: entry.device })
    return { success: true, stopped: true, stream_status: 'stopped' as const }
  })
}

export async function shutdownAndroidLogStreams(options: { finalExit?: boolean } = {}) {
  if (options.finalExit) {
    markAndroidLogStreamsClosing()
    await Promise.all([...activeLogStreams.values()].map(terminateStreamProcess))
    await Promise.all([...ownedAndroidLogFiles].map(file =>
      fsPromises.unlink(file).then(() => ownedAndroidLogFiles.delete(file), () => undefined)
    ))
  }
  await drainAndroidLogSessionQueues()
  const files = new Set<string>(ownedAndroidLogFiles)
  ownedAndroidLogFiles.clear()
  const active = [...activeLogStreams.entries()]
  activeLogStreams.clear()
  for (const [, entry] of active) {
    files.add(entry.file)
    await terminateStreamProcess(entry)
  }
  for (const [, ended] of endedLogStreams) files.add(ended.file)
  endedLogStreams.clear()
  await Promise.all([...files].map(file => fsPromises.unlink(file).catch(() => undefined)))
  await privateFiles.cleanup()
}

function parsePersistedLine(line: string): StreamLogEntry {
  try {
    const obj = JSON.parse(line) as StreamLogEntry
    if (typeof obj._iso === 'undefined') {
      const d = obj.timestamp ? new Date(obj.timestamp) : null
      obj._iso = d && !isNaN(d.getTime()) ? d.toISOString() : null
    }
    if (typeof obj.crash === 'undefined') {
      const msg = (obj.message || '').toString()
      const exMatch = msg.match(/\b([A-Za-z0-9_$.]+Exception)\b/)
      obj.crash = Boolean(/FATAL EXCEPTION/i.test(msg) || exMatch)
      if (exMatch) obj.exception = exMatch[1]
    }
    return obj
  } catch {
    return { message: line, _iso: null, crash: false }
  }
}

function parseSinceMillis(since?: string): number | null {
  if (!since) return null
  if (/^\d+$/.test(since)) return Number(since)
  const parsed = new Date(since)
  return isNaN(parsed.getTime()) ? null : parsed.getTime()
}

export async function collectReadLogStream(sessionId: string = 'default', limit: number = 100, since?: string) {
  const active = activeLogStreams.get(sessionId)
  const ended = endedLogStreams.get(sessionId)
  const tmpDir = process.env.TMPDIR || '/tmp'
  const file = active?.file ?? ended?.file ?? path.join(tmpDir, `mobile-debug-log-${sessionId}.ndjson`)
  const device = active?.device ?? ended?.device
  const exists = await fsPromises.stat(file).then(() => true, () => false)
  const stream_status: LogStreamStatus = active ? 'active' : ended ? ended.status : exists ? 'untracked' : 'not_found'
  const base = { ...(device ? { device } : {}), stream_status }

  try {
    const data = exists ? await fsPromises.readFile(file, 'utf8').catch(() => '') : ''
    if (!data) return { ...base, entries: [], crash_summary: { crash_detected: false } }
    const parsed = data.split(/\r?\n/).filter(Boolean).map(parsePersistedLine)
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
