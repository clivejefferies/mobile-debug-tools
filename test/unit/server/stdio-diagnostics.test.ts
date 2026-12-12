import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

// Exercise the real entrypoint and raw wire, including startup diagnostics and
// repeated failing probes. No SDK parser may discard or hide non-JSON lines.
const fixture = mkdtempSync(join(tmpdir(), 'mcp-stdio-'))
const adb = join(fixture, 'adb')
writeFileSync(adb, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "fake adb"; exit 0; fi\nexit 1\n', { mode: 0o700 })
const child = spawn(process.execPath, ['dist/server.js'], {
  env: {
    ...process.env,
    MOBILE_DEBUG_MCP_STARTUP_HEALTHCHECK: '1',
    ADB_PATH: adb,
    XCRUN_PATH: '/missing-mobile-debug-test/xcrun',
    EMULATOR_PATH: '/missing-mobile-debug-test/emulator',
    MCP_IDB_PATH: '/missing-mobile-debug-test/idb'
  },
  stdio: ['pipe', 'pipe', 'pipe']
})
const lines: string[] = []
let stderr = ''
child.stderr.on('data', chunk => { stderr += String(chunk) })
const reader = createInterface({ input: child.stdout })
const replies = new Map<number, (value: Record<string, unknown>) => void>()
reader.on('line', line => {
  lines.push(line)
  try {
    const message = JSON.parse(line)
    replies.get(message.id)?.(message)
  } catch { /* Assert every captured line below, including malformed diagnostics. */ }
})
let id = 0
async function request(method: string, params: Record<string, unknown>) {
  const requestId = ++id
  const response = new Promise<Record<string, unknown>>(resolve => { replies.set(requestId, resolve) })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n')
  const result = await response
  assert.equal(result.error, undefined, JSON.stringify(result))
  return result
}
const timeout = setTimeout(() => { child.kill('SIGKILL') }, 30000)
try {
  await Promise.race([
    (async () => {
      await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'stdio-regression', version: '1' } })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
      for (let i = 0; i < 2; i++) await request('tools/call', { name: 'get_system_status', arguments: {} })
      await request('tools/list', {}) // The connection remains usable after probes.
      child.stdin.end()
    })(),
    once(child, 'close').then(() => { throw new Error('Server exited before requests completed') })
  ])
  await once(child, 'close')
  assert.equal(child.exitCode, 0)
  assert.ok(lines.length >= 4)
  for (const line of lines) {
    const message = JSON.parse(line)
    assert.equal(message.jsonrpc, '2.0')
    assert.ok('method' in message || ('id' in message && ('result' in message || 'error' in message)))
  }
  assert.match(stderr, /\[get_system_status\] adb devices failed/)
  assert.match(stderr, /\[startup\] system status summary/)
} finally {
  clearTimeout(timeout)
  if (child.exitCode === null) child.kill('SIGKILL')
  reader.close()
  rmSync(fixture, { recursive: true, force: true })
}
console.log('MCP stdout contains only JSON-RPC; diagnostics use stderr: PASS')
