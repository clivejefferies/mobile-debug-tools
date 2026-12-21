import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { buildReadinessFixture, readinessAppId } from '../../../fixtures/readiness-app/build.js'

const client = new Client({ name: 'long-press-device-test', version: '1.0.0' })
const transport = new StdioClientTransport({ command: process.execPath, args: ['dist/server.js'], stderr: 'pipe' })

async function call(name: string, args: Record<string, unknown> = {}) {
  const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 })
  const item = response.content.find(item => item.type === 'text')
  assert(item?.type === 'text', `Expected text response from ${name}`)
  return JSON.parse(item.text) as Record<string, any>
}

try {
  await client.connect(transport)
  const discovery = await call('list_devices')

  for (const platform of ['android', 'ios'] as const) {
    if (platform === 'ios' && process.platform !== 'darwin') {
      console.log(`Skipping iOS long-press test on ${process.platform}`)
      continue
    }
    const device = discovery.devices?.find((d: Record<string, any>) =>
      d.platform === platform && d.simulator && (platform === 'android' || d.booted)
    ) ?? discovery.devices?.find((d: Record<string, any>) => d.platform === platform && platform === 'android')
    assert(device, `A connected/booted ${platform} target is required`)

    const fixture = buildReadinessFixture(platform)
    try {
      if (platform === 'android') {
        try { execFileSync(process.env.ADB_PATH || 'adb', ['-s', device.id, 'uninstall', readinessAppId], { stdio: 'ignore' }) } catch { /* not installed */ }
      }
      console.log(`[${platform}] installing fixture on ${device.id}...`)
      const installRes = await call('install_app', { platform, projectType: 'native', deviceId: device.id, appPath: fixture.artifact })
      assert.equal(installRes.installed, true, `install_app failed on ${platform}: ${JSON.stringify(installRes)}`)

      console.log(`[${platform}] starting ${readinessAppId}...`)
      const startRes = await call('start_app', { platform, deviceId: device.id, appId: readinessAppId, verificationMode: 'full' })
      assert.equal(startRes.success, true, `start_app failed on ${platform}: ${JSON.stringify(startRes)}`)

      console.log(`[${platform}] waiting for Hold me...`)
      const ready = await call('wait_for_ui', {
        platform, deviceId: device.id, selector: { text: 'Hold me' }, condition: 'visible', timeoutMs: 15000
      })
      assert.equal(ready.status, 'success', `Hold me button not visible on ${platform}: ${JSON.stringify(ready)}`)

      console.log(`[${platform}] dispatching long_press...`)
      const lp = await call('long_press', {
        platform,
        deviceId: device.id,
        selector: { text: 'Hold me' },
        durationMs: 800,
        actionTimeoutMs: 15000,
        verificationMode: 'full'
      })
      assert.equal(lp.success, true, `long_press failed on ${platform}: ${JSON.stringify(lp)}`)
      assert.equal(lp.action_type, 'long_press')
      assert.equal(lp.duration_ms, 800)
      assert.equal(lp.capabilities?.supported, true)
      assert.equal(lp.lifecycle_state, 'pending_verification')

      const verifiedAction = await call('expect_element_visible', {
        platform, deviceId: device.id, selector: { text: 'Context Action' }, timeoutMs: 10000
      })
      assert.equal(verifiedAction.success, true, `Context Action not visible after long_press on ${platform}: ${JSON.stringify(verifiedAction)}`)

      const verifiedStatus = await call('expect_element_visible', {
        platform, deviceId: device.id, selector: { text: 'Context Menu Open' }, timeoutMs: 10000
      })
      assert.equal(verifiedStatus.success, true, `Context Menu Open not visible after long_press on ${platform}: ${JSON.stringify(verifiedStatus)}`)

      console.log(`PASS ${platform} (${device.id}) long_press verified via fresh UI evidence`)
    } finally {
      await call('terminate_app', { platform, deviceId: device.id, appId: readinessAppId }).catch(() => {})
      rmSync(fixture.directory, { recursive: true, force: true })
    }
  }
} finally {
  await client.close().catch(() => {})
}
