#!/usr/bin/env node
import { debuggerSessions, iosDebuggerSessions } from './debugger/sessions.js'
import { ToolsObserve } from './observe/index.js'
import { systemTraces } from './observe/system-trace.js'
import { httpTraces } from './observe/network/http-trace/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createServer } from './server-core.js'
import { getSystemStatus } from './system/index.js'

const server = createServer()

if (process.env.MOBILE_DEBUG_MCP_STARTUP_HEALTHCHECK === '1') {
  getSystemStatus().then((res) => {
    console.error('[startup] system status summary:', { adb: 'adbAvailable' in res ? res.adbAvailable : false, ios: 'iosAvailable' in res ? res.iosAvailable : false, devices: 'devices' in res ? res.devices : 0, iosDevices: 'iosDevices' in res ? res.iosDevices : 0 })
  }).catch((e) => console.warn('[startup] healthcheck failed:', e instanceof Error ? e.message : String(e)))
}

const transport = new StdioServerTransport()

let shuttingDown = false
async function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  const deadline = setTimeout(() => { console.error('System trace shutdown cleanup timed out; owned device captures remain duration-bounded.'); process.exit(1) }, 10000)
  let exitCode = 0
  try {
    const [remaining, debuggers, iosDebuggers, incompleteHttpTraces] = await Promise.all([
      systemTraces.shutdown(),
      debuggerSessions.shutdown(),
      iosDebuggerSessions.shutdown(),
      httpTraces.shutdown(),
      ToolsObserve.shutdownLogStreams({ finalExit: true })
    ])
    if (incompleteHttpTraces.length) {
      exitCode = 1
      console.error('HTTP trace shutdown cleanup incomplete:', incompleteHttpTraces)
    }
    if ((debuggers.length + iosDebuggers.length)) { exitCode = 1; console.error('Debugger shutdown cleanup incomplete', [...debuggers, ...iosDebuggers].map(s => s.cleanup)) }
    if (remaining.length) {
      exitCode = 1
      console.error('System trace shutdown cleanup incomplete:', remaining.map(s => ({ trace_id: s.trace_id, device: s.device, cleanup: s.cleanup })))
    }
    await server.close()
  } catch { exitCode = 1; console.error('Server shutdown cleanup failed.') }
  finally { clearTimeout(deadline); process.exit(exitCode) }
}
server.onclose = () => { void shutdown() }
process.stdin.on('end', () => { void shutdown() })
process.on('SIGINT', () => { void shutdown() })
process.on('SIGTERM', () => { void shutdown() })

async function main() {
  await server.connect(transport)
}

main().catch((error) => {
  console.error('Server failed to start:', error)
})
