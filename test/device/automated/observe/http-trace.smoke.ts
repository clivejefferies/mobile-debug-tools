import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { buildHttpInspectionFixture, httpInspectionAppId } from '../../../fixtures/http-inspection-app/build.js'
import { startControlledHttpsOrigin } from './http-inspection-support.js'

const androidDevice = process.env.MCP_HTTP_TRACE_ANDROID_DEVICE
const iosDevice = process.env.MCP_HTTP_TRACE_IOS_DEVICE
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function runCmd(cmd: string, args: string[], timeout = 30_000): string {
  return execFileSync(cmd, args, { encoding: 'utf8', timeout, stdio: 'pipe' }).trim()
}

function tryCmd(cmd: string, args: string[], timeout = 30_000) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', timeout, stdio: 'pipe' })
  return { ok: res.status === 0, stdout: (res.stdout ?? '').trim(), stderr: (res.stderr ?? '').trim() }
}

function resolveAdb(): string {
  const sdk = process.env.ANDROID_HOME ?? path.join(process.env.HOME ?? '', 'Library/Android/sdk')
  const candidate = path.join(sdk, 'platform-tools/adb')
  return existsSync(candidate) ? candidate : 'adb'
}

async function runSmoke() {
  if (process.env.SKIP_DEVICE_TESTS === '1' || (!androidDevice && !iosDevice)) {
    console.log('HTTP trace device smoke: SKIPPED (set MCP_HTTP_TRACE_ANDROID_DEVICE and/or MCP_HTTP_TRACE_IOS_DEVICE)')
    return
  }

  const origin = await startControlledHttpsOrigin()
  try {
    const client = new Client({ name: 'http-trace-smoke', version: '1.0.0' })
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['dist/server.js'],
      env: { ...process.env, NODE_EXTRA_CA_CERTS: origin.ca.certPath },
      stderr: 'pipe'
    })
    const callJson = async (name: string, args: Record<string, unknown>) => {
      const resp = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 }) as {
        content?: Array<{ type: string; text?: string }>
      }
      const text = resp.content?.find((item) => item.type === 'text')?.text
      assert.ok(text, `Expected JSON text from ${name}`)
      return JSON.parse(text) as Record<string, unknown>
    }

    await client.connect(transport)
    try {
      if (androidDevice) {
        const adb = resolveAdb()
        const preProxy = runCmd(adb, ['-s', androidDevice, 'shell', 'settings', 'get', 'global', 'http_proxy'])
        assert.ok(preProxy === 'null' || preProxy === '' || preProxy === ':0', `Pre-existing proxy active on ${androidDevice}: ${preProxy}`)
        const prePkg = tryCmd(adb, ['-s', androidDevice, 'shell', 'pm', 'path', httpInspectionAppId])
        assert.equal(prePkg.stdout, '', `Fixture already installed on ${androidDevice}`)

        const instrTrace = await callJson('start_http_trace', {
          platform: 'android',
          deviceId: androidDevice,
          mode: 'instrumentation',
          appId: httpInspectionAppId,
          includeHeaders: true,
          includeBodies: true
        }) as { success: boolean; trace_id: string }
        assert.equal(instrTrace.success, true)

        const built = buildHttpInspectionFixture({
          platform: 'android',
          variant: 'debug_user_ca',
          originCaPem: origin.ca.certPem
        })
        let installed = false
        try {
          try {
            runCmd(adb, ['-s', androidDevice, 'install', built.artifact], 60_000)
            installed = true
            const targetUrl = `https://10.0.2.2:${origin.port}/api/v1/orders?token=smoke-secret-1&orderId=42`
            runCmd(adb, [
              '-s', androidDevice, 'shell',
              `am start -S -W -n '${httpInspectionAppId}/.MainActivity' --es target_url '${targetUrl}' --es mode standard_https --es run_tag smoke_instr --ez instrument true`
            ])
            await sleep(2500)
            const trace = await callJson('get_http_trace', { sessionId: instrTrace.trace_id, statusClass: '2xx' }) as {
              event_count: number
              events: Array<{ statusCode: number; requestHeaders?: Record<string, string>; responseHeaders?: Record<string, string> }>
            }
            assert.ok(trace.event_count >= 1, `Expected Android instrumentation event, got ${JSON.stringify(trace)}`)
            assert.equal(trace.events[0].statusCode, 201)
            assert.equal(trace.events[0].requestHeaders?.authorization, '[REDACTED]')
            assert.equal(trace.events[0].responseHeaders?.['set-cookie'], '[REDACTED]')
            assert.ok(!JSON.stringify(trace).includes('smoke-secret-1'))
          } finally {
            const stopRes = await callJson('stop_http_trace', { sessionId: instrTrace.trace_id }) as {
              success: boolean
              cleanup: { stream_stopped: boolean; warnings: string[] }
            }
            assert.equal(stopRes.success, true)
            assert.equal(stopRes.cleanup.stream_stopped, true)
            assert.equal(stopRes.cleanup.warnings.length, 0)
          }
        } finally {
          try {
            if (installed) {
              const uninst = tryCmd(adb, ['-s', androidDevice, 'uninstall', httpInspectionAppId])
              assert.equal(uninst.ok, true, `Android fixture uninstall failed: ${uninst.stderr}`)
            }
          } finally {
            rmSync(built.directory, { recursive: true, force: true })
          }
        }
        console.log('Android HTTP trace smoke (instrumentation via MCP): PASS')
      }

      if (iosDevice) {
        const hostProxyBefore = runCmd('scutil', ['--proxy'])
        const built = buildHttpInspectionFixture({ platform: 'ios' })
        const cloneName = `mcp-http-trace-smoke-${Date.now()}`
        const cloneUdid = runCmd('xcrun', ['simctl', 'clone', iosDevice, cloneName], 60_000)
        try {
          runCmd('xcrun', ['simctl', 'boot', cloneUdid], 60_000)
          runCmd('xcrun', ['simctl', 'bootstatus', cloneUdid, '-b'], 120_000)
          const startRes = await callJson('start_http_trace', {
            platform: 'ios',
            deviceId: cloneUdid,
            mode: 'proxy',
            includeHeaders: true,
            includeBodies: true
          }) as { success: boolean; trace_id: string; proxy: { port: number } }
          assert.equal(startRes.success, true)
          try {
            runCmd('xcrun', ['simctl', 'install', cloneUdid, built.artifact])
            const dataContainer = runCmd('xcrun', ['simctl', 'get_app_container', cloneUdid, httpInspectionAppId, 'data'])
            mkdirSync(path.join(dataContainer, 'Documents'), { recursive: true })
            writeFileSync(path.join(dataContainer, 'Documents/mcp-config.json'), JSON.stringify({
              MCP_TARGET_URL: `https://127.0.0.1.nip.io:${origin.port}/api/v1/orders?token=ios-smoke-secret&orderId=9`,
              MCP_MODE: 'standard_https',
              MCP_RUN_TAG: 'ios_smoke'
            }))
            const startAppRes = await callJson('start_app', { platform: 'ios', deviceId: cloneUdid, appId: httpInspectionAppId, verificationMode: 'none' }) as { success?: boolean; appStarted?: boolean; error?: string }
            assert.equal(startAppRes.success, true, `iOS start_app failed: ${JSON.stringify(startAppRes)}`)
            const trace = await callJson('get_http_trace', { sessionId: startRes.trace_id, statusClass: '2xx', waitForMs: 12000 }) as {
              event_count: number
              events: Array<{ statusCode: number; requestHeaders?: Record<string, string>; responseHeaders?: Record<string, string> }>
            }
            assert.ok(trace.event_count >= 1, `Expected iOS proxy trace event, got ${JSON.stringify(trace)}`)
            assert.equal(trace.events[0].statusCode, 201)
            assert.equal(trace.events[0].requestHeaders?.authorization, '[REDACTED]')
            assert.equal(trace.events[0].responseHeaders?.['set-cookie'], '[REDACTED]')
            assert.ok(!JSON.stringify(trace).includes('ios-smoke-secret'))
            assert.equal(runCmd('scutil', ['--proxy']), hostProxyBefore, 'macOS host proxy must remain untouched')
          } finally {
            const stopRes = await callJson('stop_http_trace', { sessionId: startRes.trace_id }) as {
              success: boolean
              cleanup: { ca_destroyed: boolean; warnings: string[] }
            }
            assert.equal(stopRes.success, true)
            assert.equal(stopRes.cleanup.ca_destroyed, true)
            assert.equal(stopRes.cleanup.warnings.length, 0)
          }
        } finally {
          tryCmd('xcrun', ['simctl', 'shutdown', cloneUdid], 30_000)
          const del = tryCmd('xcrun', ['simctl', 'delete', cloneUdid], 30_000)
          rmSync(built.directory, { recursive: true, force: true })
          assert.equal(del.ok, true, `Disposable iOS simulator cleanup failed: ${del.stderr}`)
        }
        console.log('iOS Simulator HTTP trace smoke (proxy via MCP on disposable clone): PASS')
      }
    } finally {
      await client.close()
    }
  } finally {
    await origin.close()
  }
}

runSmoke().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
