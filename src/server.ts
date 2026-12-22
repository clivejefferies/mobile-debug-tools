#!/usr/bin/env node
import { debuggerSessions, iosDebuggerSessions } from './debugger/sessions.js'
import { ToolsObserve } from './observe/index.js'
import { systemTraces } from './observe/system-trace.js'
import { httpTraces } from './observe/network/http-trace/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { resolveDefaultResponseModeConfig, setDefaultResponseMode } from './contracts/execution-controls.js'
import { createServer } from './server-core.js'
import { resolveToolsetConfig } from './server/toolsets.js'
import { getSystemStatus } from './system/index.js'

let tools
let defaultResponseMode
try {
  tools = resolveToolsetConfig()
  defaultResponseMode = resolveDefaultResponseModeConfig()
  setDefaultResponseMode(defaultResponseMode)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}

const server = createServer({ tools, defaultResponseMode })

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
    const settled = await Promise.allSettled([
      systemTraces.shutdown(),
      debuggerSessions.shutdown(),
      iosDebuggerSessions.shutdown(),
      httpTraces.shutdown(),
      ToolsObserve.shutdownLogStreams({ finalExit: true })
    ])
    const [traceRes, dbgRes, iosDbgRes, httpRes, logRes] = settled
    for (const [label, res] of [
      ['systemTraces', traceRes], ['debuggerSessions', dbgRes],
      ['iosDebuggerSessions', iosDbgRes], ['httpTraces', httpRes], ['logStreams', logRes]
    ] as const) {
      if (res.status === 'rejected') {
        exitCode = 1
        console.error(`Shutdown cleanup rejected (${label}):`, res.reason instanceof Error ? res.reason.message : String(res.reason))
      }
    }
    const debuggers = dbgRes.status === 'fulfilled' ? dbgRes.value : []
    const iosDebuggers = iosDbgRes.status === 'fulfilled' ? iosDbgRes.value : []
    if (debuggers.length + iosDebuggers.length) {
      exitCode = 1
      console.error('Debugger shutdown cleanup incomplete', [...debuggers, ...iosDebuggers].map(s => s.cleanup))
    }
    if (traceRes.status === 'fulfilled' && traceRes.value.length) {
      exitCode = 1
      console.error('System trace shutdown cleanup incomplete:', traceRes.value.map(s => ({ trace_id: s.trace_id, device: s.device, cleanup: s.cleanup })))
    }
    if (httpRes.status === 'fulfilled' && httpRes.value.length) {
      exitCode = 1
      console.error('HTTP trace shutdown cleanup incomplete:', httpRes.value)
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
