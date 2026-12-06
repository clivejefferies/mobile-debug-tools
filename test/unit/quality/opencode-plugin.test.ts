import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import plugin from '../../../agent-plugin/opencode/index.js'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const packageInfo = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')) as { version: string }
const serverPin = JSON.parse(await readFile(path.join(root, 'agent-plugin/opencode/server.json'), 'utf8')) as {
  package: string
  version: string
}
const canonicalSkillFile = path.join(root, 'agent-plugin/skills/mobile-debug-mcp/SKILL.md')
const packagedSkillFile = path.join(root, 'agent-plugin/opencode/skills/mobile-debug-mcp/SKILL.md')
const projectDirectory = '/tmp/opencode-mobile-debug-tools-test'

const mcpServers: Record<string, { type: string; command: string[]; cwd?: string }> = {}
const skills: Array<{ id: string; name: string; description?: string; path: string; content: string }> = []

await plugin.setup({
  location: { directory: projectDirectory },
  mcp: {
    async transform(callback) {
      callback({
        set(name, config) {
          mcpServers[name] = config
        },
      })
    },
  },
  skill: {
    async transform(callback) {
      callback({
        add(skill) {
          skills.push(skill)
        },
      })
    },
  },
})

assert.equal(plugin.id, 'mobile-debug-tools')
assert.equal(serverPin.package, 'mobile-debug-mcp')
assert.equal(serverPin.version, packageInfo.version, 'the OpenCode plugin must pin the current MCP release')
assert.deepEqual(mcpServers, {
  'mobile-debug-mcp': {
    type: 'local',
    command: ['npx', '--yes', `mobile-debug-mcp@${packageInfo.version}`, 'server'],
    cwd: projectDirectory,
  },
})

assert.equal(skills.length, 1)
const [skill] = skills
assert.equal(skill.id, 'mobile-debug-mcp')
assert.equal(skill.name, 'mobile-debug-mcp')
assert.equal(
  skill.description,
  'Use mobile-debug MCP to inspect, interact with, and verify any Android or iOS app on a device or emulator.',
)
assert.equal(skill.path, packagedSkillFile)
const skillSource = await readFile(canonicalSkillFile, 'utf8')
assert.equal(await readFile(packagedSkillFile, 'utf8'), skillSource, 'the packaged skill must match its canonical source')
assert.equal(skill.content, skillSource.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, ''))
assert.match(skill.content, /^# Mobile-debug MCP usage/m)

console.log('PASS OpenCode plugin: pinned MCP server, project cwd, shared skill')
