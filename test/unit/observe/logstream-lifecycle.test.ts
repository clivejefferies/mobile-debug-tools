import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ToolsObserve } from '../../../src/observe/index.js'
import { startLogStream as startIOSLogStream, collectReadLogStream as readIOSLogStream } from '../../../src/observe/ios/log-stream.js'
import { ownedIOSLogFiles } from '../../../src/observe/ios/context.js'
import { activeLogStreams } from '../../../src/observe/android/context.js'

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true }
  catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH' }
}

async function waitUntil<T>(probe: () => Promise<T>, predicate: (value: T) => boolean, timeoutMs = 3000): Promise<T> {
  const deadline = performance.now() + timeoutMs
  let last = await probe()
  while (!predicate(last) && performance.now() < deadline) {
    await delay(25)
    last = await probe()
  }
  return last
}

function ownedLogFiles(root: string): string[] {
  return readdirSync(root)
    .filter(name => name.startsWith('mobile-debug-android-logs-'))
    .flatMap(name => readdirSync(path.join(root, name)).map(file => path.join(root, name, file)))
}

async function run() {
  const dir = mkdtempSync(path.join(tmpdir(), 'mcp-logstream-lifecycle-'))
  const fakeAdb = path.join(dir, 'adb')
  const pidRecord = path.join(dir, 'logcat.pid')
  const allPidsRecord = path.join(dir, 'logcat-all.pids')
  const savedAdb = process.env.ADB_PATH
  const savedTmp = process.env.TMPDIR

  writeFileSync(fakeAdb, `#!/usr/bin/env node
const fs = require('fs')
const args = process.argv.slice(2)
if (args[0] === 'devices') {
  console.log('List of devices attached\\nemulator-5554\\tdevice product:sdk model:sdk')
  process.exit(0)
}
if (args.includes('getprop')) {
  if (args.includes('ro.build.version.release')) console.log('16')
  else if (args.includes('ro.product.model')) console.log('sdk_gphone64_arm64')
  else if (args.includes('ro.kernel.qemu')) console.log('1')
  process.exit(0)
}
if (args.includes('pidof')) {
  const wait = Number(process.env.FAKE_PIDOF_DELAY_MS || '0')
  setTimeout(() => { console.log('4242'); process.exit(0) }, wait)
  return
}
if (args.includes('logcat') && args.includes('-d')) {
  console.log('12-06 14:00:00.000  4242  4242 I FreshLogs: fallback_get_logs_line')
  process.exit(0)
}
if (args.includes('logcat')) {
  fs.writeFileSync(${JSON.stringify(pidRecord)}, String(process.pid))
  fs.appendFileSync(${JSON.stringify(allPidsRecord)}, String(process.pid) + '\\n')
  console.log('12-06 14:01:00.000  4242  4242 E LiveStream: fresh_stream_line')
  if (process.env.FAKE_LOGCAT_EXIT === '1') {
    setTimeout(() => process.exit(0), 40)
  } else {
    setInterval(() => {}, 1000)
  }
  return
}
if (args.includes('wm') && args.includes('size')) {
  console.log('Physical size: 720x1600')
  process.exit(0)
}
if (args.some(a => a.includes('uiautomator dump'))) {
  console.log('<hierarchy><node class="android.widget.TextView" text="Home" bounds="[0,0][100,40]" /></hierarchy>UI hierchary dumped to: /proc/self/fd/1')
  process.exit(0)
}
if (args.includes('dumpsys')) {
  console.log('mResumedActivity: ActivityRecord{u0 com.example.app/.MainActivity}')
  process.exit(0)
}
console.log('OK')
`)
  chmodSync(fakeAdb, 0o755)

  try {
    process.env.ADB_PATH = fakeAdb
    process.env.TMPDIR = dir

    // 1. Unknown session reports stream_status: 'not_found'; untracked file reports 'untracked'
    const missing = await ToolsObserve.readLogStreamHandler({ platform: 'android', sessionId: 'never-started' })
    assert.equal((missing as any).stream_status, 'not_found')
    assert.deepEqual(missing.entries, [])

    const untrackedId = 'leftover-file'
    writeFileSync(path.join(dir, `mobile-debug-log-${untrackedId}.ndjson`),
      JSON.stringify({ timestamp: '2026-12-06T00:00:00.000Z', level: 'E', tag: 'Old', message: 'FATAL EXCEPTION: stale' }) + '\n')
    const untracked = await ToolsObserve.readLogStreamHandler({ platform: 'android', sessionId: untrackedId })
    assert.equal((untracked as any).stream_status, 'untracked')
    assert.equal(untracked.entries.length, 1)

    // capture_debug_snapshot ignores untracked/non-active log stream files and falls back to get_logs
    const snapUntracked: any = await ToolsObserve.captureDebugSnapshotHandler({
      platform: 'android', deviceId: 'emulator-5554', sessionId: untrackedId, includeScreenshot: false, includeLogs: true
    })
    assert.ok(snapUntracked.raw.logs.some((l: any) => String(l.message).includes('fallback_get_logs_line')),
      `snapshot must fall back to get_logs when stream is untracked: ${JSON.stringify(snapUntracked.raw.logs)}`)

    // 2. start_log_stream ignores the legacy temp file, reports 'active', and stop_log_stream reports 'stopped'
    const started = await ToolsObserve.startLogStreamHandler({
      platform: 'android', deviceId: 'emulator-5554', packageName: 'com.example.app', sessionId: untrackedId, level: 'error'
    })
    assert.equal(started.success, true)
    assert.equal((started as any).stream_status, 'active')

    const activeRead: any = await waitUntil(
      () => ToolsObserve.readLogStreamHandler({ platform: 'android', sessionId: untrackedId }),
      (res: any) => res.entries.some((e: any) => String(e.message).includes('fresh_stream_line'))
    )
    assert.equal(activeRead.stream_status, 'active')
    assert.equal(activeRead.device?.id, 'emulator-5554')
    assert.equal(activeRead.entries.some((e: any) => String(e.message).includes('stale')), false, 'stale pre-start crash must stay out of the new stream')
    assert.equal(activeRead.entries.some((e: any) => String(e.message).includes('fresh_stream_line')), true)

    const stoppedOnce: any = await ToolsObserve.stopLogStreamHandler({ platform: 'android', sessionId: untrackedId })
    assert.deepEqual(stoppedOnce, { success: true, stopped: true, stream_status: 'stopped' })
    const stoppedTwice: any = await ToolsObserve.stopLogStreamHandler({ platform: 'android', sessionId: untrackedId })
    assert.deepEqual(stoppedTwice, { success: true, stopped: false, stream_status: 'stopped' })

    // 2b. Overlapping concurrent start_log_stream calls on the same sessionId serialize cleanly without orphaning children
    writeFileSync(allPidsRecord, '')
    process.env.FAKE_PIDOF_DELAY_MS = '40'
    const [concurrentA, concurrentB] = await Promise.all([
      ToolsObserve.startLogStreamHandler({ platform: 'android', deviceId: 'emulator-5554', packageName: 'com.example.app', sessionId: 'race-session' }),
      ToolsObserve.startLogStreamHandler({ platform: 'android', deviceId: 'emulator-5554', packageName: 'com.example.app', sessionId: 'race-session' })
    ])
    delete process.env.FAKE_PIDOF_DELAY_MS
    assert.equal(concurrentA.success, true)
    assert.equal(concurrentB.success, true)
    await waitUntil(
      () => ToolsObserve.readLogStreamHandler({ platform: 'android', sessionId: 'race-session' }),
      (res: any) => res.entries.some((e: any) => String(e.message).includes('fresh_stream_line'))
    )
    const activeRacePid = activeLogStreams.get('race-session')?.proc.pid ?? 0
    assert.ok(activeRacePid > 0 && pidAlive(activeRacePid), 'latest stream child must remain active')
    const spawnedRacePids = readFileSync(allPidsRecord, 'utf8').trim().split('\n').map(Number).filter(Boolean)
    assert.ok(spawnedRacePids.includes(activeRacePid))
    for (const pid of spawnedRacePids) {
      if (pid !== activeRacePid) assert.equal(pidAlive(pid), false, 'superseded overlapping stream child must be terminated')
    }
    await ToolsObserve.stopLogStreamHandler({ platform: 'android', sessionId: 'race-session' })
    assert.equal(pidAlive(activeRacePid), false)

    // 2c. >100 ended sessions still have all owned temp files unlinked on shutdownLogStreams
    const bulkIds = Array.from({ length: 105 }, (_, i) => `evict-${i}`)
    for (let offset = 0; offset < bulkIds.length; offset += 25) {
      await Promise.all(bulkIds.slice(offset, offset + 25).map(async sid => {
        await ToolsObserve.startLogStreamHandler({ platform: 'android', deviceId: 'emulator-5554', packageName: 'com.example.app', sessionId: sid })
        await ToolsObserve.stopLogStreamHandler({ platform: 'android', sessionId: sid })
      }))
    }
    assert.ok(ownedLogFiles(dir).length >= bulkIds.length)
    await ToolsObserve.shutdownLogStreams()
    assert.equal(ownedLogFiles(dir).length, 0, 'shutdownLogStreams must unlink owned files even after endedLogStreams cap eviction')
    assert.equal(existsSync(path.join(dir, `mobile-debug-log-${untrackedId}.ndjson`)), true)

    // 3. Unexpected stream exit (simulated emulator disconnect) transitions stream_status to 'exited'
    process.env.FAKE_LOGCAT_EXIT = '1'
    await ToolsObserve.startLogStreamHandler({
      platform: 'android', deviceId: 'emulator-5554', packageName: 'com.example.app', sessionId: 'disconnect-stream'
    })
    const exitedRead: any = await waitUntil(
      () => ToolsObserve.readLogStreamHandler({ platform: 'android', sessionId: 'disconnect-stream' }),
      (res: any) => res.stream_status === 'exited'
    )
    assert.equal(exitedRead.stream_status, 'exited')
    delete process.env.FAKE_LOGCAT_EXIT

    await ToolsObserve.shutdownLogStreams()

    // 4. Real server.js SIGTERM shutdown kills active logcat child and unlinks owned temp file
    const shutdownSession = 'server-shutdown-stream'
    const localStart = await ToolsObserve.startLogStreamHandler({
      platform: 'android', deviceId: 'emulator-5554', packageName: 'com.example.app', sessionId: shutdownSession
    })
    assert.equal(localStart.success, true)
    const localFile = activeLogStreams.get(shutdownSession)!.file
    const localPid = activeLogStreams.get(shutdownSession)!.proc.pid
    const localRead = await waitUntil(
      () => ToolsObserve.readLogStreamHandler({ platform: 'android', sessionId: shutdownSession }),
      result => result.entries.length > 0
    )
    assert.ok(localRead.entries.length > 0)
    writeFileSync(pidRecord, '')
    let transport: StdioClientTransport | undefined
    let client: Client | undefined
    let childPid = 0
    try {
      transport = new StdioClientTransport({
        command: process.execPath,
        args: ['dist/server.js'],
        env: { ...process.env, ADB_PATH: fakeAdb, TMPDIR: dir } as Record<string, string>,
        stderr: 'pipe'
      })
      client = new Client({ name: 'logstream-shutdown-test', version: '1.0.0' })
      await client.connect(transport)
      const reply = await client.callTool({
        name: 'start_log_stream',
        arguments: { platform: 'android', deviceId: 'emulator-5554', packageName: 'com.example.app', sessionId: shutdownSession }
      })
      const startPayload = JSON.parse(((reply.content as any[])[0]).text)
      assert.equal(startPayload.success, true)
      childPid = await waitUntil(
        async () => Number((existsSync(pidRecord) ? readFileSync(pidRecord, 'utf8') : '').trim()) || 0,
        pid => pid > 0 && pidAlive(pid)
      )
      assert.ok(childPid > 0 && pidAlive(childPid), 'spawned logcat child should be alive before server shutdown')
      const [shutdownFile] = ownedLogFiles(dir).filter(file => file !== localFile)
      assert.ok(shutdownFile && existsSync(shutdownFile))

      process.kill(transport.pid!, 'SIGTERM')
      const waitDeadline = performance.now() + 3000
      while ((pidAlive(childPid) || existsSync(shutdownFile)) && performance.now() < waitDeadline) {
        await delay(40)
      }
      assert.equal(pidAlive(childPid), false, 'server shutdown must terminate owned logcat child')
      assert.equal(existsSync(shutdownFile), false, 'server shutdown must unlink owned log stream temp file')
      assert.ok(localPid && pidAlive(localPid), 'shutdown must leave the other server’s child running')
      assert.ok(existsSync(localFile), 'shutdown must preserve the other server’s log file')
    } finally {
      if (transport?.pid && pidAlive(transport.pid)) {
        try { process.kill(transport.pid, 'SIGKILL') } catch { /* ignore */ }
      }
      if (childPid > 0 && pidAlive(childPid)) {
        try { process.kill(childPid, 'SIGKILL') } catch { /* ignore */ }
      }
      await client?.close().catch(() => undefined)
      await transport?.close().catch(() => undefined)
    }

    const savedXcrun = process.env.XCRUN_PATH
    process.env.XCRUN_PATH = path.join(dir, 'missing-xcrun')
    try {
      const failed = await startIOSLogStream('com.example.app', 'booted', 'failed-launch')
      assert.deepEqual(failed, { success: false, error: 'log_stream_start_failed' })
      assert.equal((await readIOSLogStream('failed-launch')).stream_status, 'not_found')
      const invalid = await startIOSLogStream('com.example.\0app', 'booted', 'invalid-launch')
      assert.deepEqual(invalid, { success: false, error: 'log_stream_start_failed' })
      assert.equal(ownedIOSLogFiles.size, 0, 'failed launches must release their log files')
    } finally {
      if (savedXcrun === undefined) delete process.env.XCRUN_PATH
      else process.env.XCRUN_PATH = savedXcrun
    }

    console.log('PASS Spec 038 log-stream isolation, status transitions, snapshot fallback, and server shutdown cleanup')
  } finally {
    delete process.env.FAKE_LOGCAT_EXIT
    if (savedAdb === undefined) delete process.env.ADB_PATH
    else process.env.ADB_PATH = savedAdb
    if (savedTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = savedTmp
    await ToolsObserve.shutdownLogStreams()
    rmSync(dir, { recursive: true, force: true })
  }
}

run().catch(error => {
  console.error(error)
  process.exitCode = 1
})
