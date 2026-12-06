import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

interface ServerPin {
  package: string
  version: string
}

interface McpConfig {
  type: 'local'
  command: string[]
  cwd?: string
}

interface McpEditor {
  set(name: string, config: McpConfig): void
}

interface SkillInfo {
  id: string
  name: string
  description?: string
  path: string
  content: string
}

interface SkillEditor {
  add(skill: SkillInfo): void
}

interface PluginContext {
  readonly location: { readonly directory: string }
  readonly mcp: { transform(callback: (editor: McpEditor) => void): Promise<unknown> }
  readonly skill: { transform(callback: (editor: SkillEditor) => void): Promise<unknown> }
}

const serverPin = JSON.parse(
  readFileSync(new URL('./server.json', import.meta.url), 'utf8'),
) as ServerPin
if (!serverPin?.package || !serverPin?.version) throw new Error('Invalid OpenCode plugin server pin')

const skillPath = fileURLToPath(new URL('./skills/mobile-debug-mcp/SKILL.md', import.meta.url))
const skill = parseSkill(readFileSync(skillPath, 'utf8'))
if (!skill.description) throw new Error('The packaged mobile-debug-mcp skill has no description')

/**
 * OpenCode V2 plugin. `Plugin.define` is an identity helper, so exporting the
 * object directly keeps this package dependency-free for local installation.
 * OpenCode's schemas accept plain strings for branded skill IDs and paths.
 */
export default {
  id: 'mobile-debug-tools',
  async setup(ctx: PluginContext): Promise<void> {
    await ctx.mcp.transform((editor) => {
      editor.set('mobile-debug-mcp', {
        type: 'local',
        command: ['npx', '--yes', `${serverPin.package}@${serverPin.version}`, 'server'],
        cwd: ctx.location.directory,
      })
    })

    await ctx.skill.transform((editor) => {
      editor.add({
        id: 'mobile-debug-mcp',
        name: skill.name,
        description: skill.description,
        path: skillPath,
        content: skill.body,
      })
    })
  },
}

function parseSkill(source: string): { name: string; description?: string; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(source)
  if (!match) return { name: 'mobile-debug-mcp', body: source }

  const [, frontmatter, body] = match
  return {
    name: readFrontmatterValue(frontmatter, 'name') ?? 'mobile-debug-mcp',
    description: readFrontmatterValue(frontmatter, 'description'),
    body,
  }
}

function readFrontmatterValue(frontmatter: string, key: string): string | undefined {
  const value = new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(frontmatter)?.[1]?.trim()
  if (!value) return undefined
  return value.replace(/^(['"])(.*)\1$/, '$2')
}
