import type { Tool } from '@modelcontextprotocol/sdk/types.js'

export type ToolsetProfile = 'all' | 'core' | 'debugger' | 'traces' | 'network'

export const VALID_TOOLSET_PROFILES: readonly ToolsetProfile[] = ['all', 'core', 'debugger', 'traces', 'network']

export const SPECIALIZED_TOOLSETS: Record<Exclude<ToolsetProfile, 'all' | 'core'>, ReadonlySet<string>> = {
  debugger: new Set([
    'get_debugger_capabilities',
    'attach_debugger',
    'get_debugger_state',
    'set_debugger_breakpoint',
    'remove_debugger_breakpoint',
    'wait_for_debugger_event',
    'get_debugger_stack',
    'get_debugger_locals',
    'step_debugger',
    'resume_debugger',
    'detach_debugger'
  ]),
  traces: new Set([
    'get_system_trace_capabilities',
    'start_system_trace',
    'get_system_trace_status',
    'stop_system_trace',
    'cancel_system_trace'
  ]),
  network: new Set([
    'get_network_activity',
    'start_http_trace',
    'get_http_trace',
    'stop_http_trace'
  ])
}

export function findProfilesForTool(toolName: string): Exclude<ToolsetProfile, 'all'>[] {
  const matches: Exclude<ToolsetProfile, 'all'>[] = []
  for (const [profile, names] of Object.entries(SPECIALIZED_TOOLSETS) as Array<[Exclude<ToolsetProfile, 'all' | 'core'>, ReadonlySet<string>]>) {
    if (names.has(toolName)) matches.push(profile)
  }
  return matches.length > 0 ? matches : ['core']
}

export function isToolInProfiles(toolName: string, profiles: readonly ToolsetProfile[]): boolean {
  if (profiles.includes('all')) return true
  const toolProfiles = findProfilesForTool(toolName)
  return profiles.some(profile => toolProfiles.includes(profile as Exclude<ToolsetProfile, 'all'>))
}

export function parseToolsetProfiles(raw?: string | readonly string[]): ToolsetProfile[] {
  const tokens = (Array.isArray(raw) ? raw : raw ? [raw] : [])
    .flatMap(entry => entry.split(','))
    .map(token => token.trim().toLowerCase())
    .filter(Boolean)

  if (tokens.length === 0) return ['all']

  const unique: ToolsetProfile[] = []
  const invalid: string[] = []
  for (const token of tokens) {
    if ((VALID_TOOLSET_PROFILES as readonly string[]).includes(token)) {
      const profile = token as ToolsetProfile
      if (!unique.includes(profile)) unique.push(profile)
    } else {
      invalid.push(token)
    }
  }

  if (invalid.length > 0) {
    throw new Error(
      `Invalid toolset profile(s): ${invalid.join(', ')}. Valid profiles: ${VALID_TOOLSET_PROFILES.join(', ')}`
    )
  }

  return unique.includes('all') ? ['all'] : unique
}

export function extractToolsCliArg(argv: readonly string[]): string | undefined {
  let value: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith('--tools=')) {
      value = arg.slice('--tools='.length)
    } else if (arg === '--tools') {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`Missing value for --tools. Valid profiles: ${VALID_TOOLSET_PROFILES.join(', ')}`)
      }
      value = next
      i++
    }
  }
  return value
}

export function resolveToolsetConfig(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): ToolsetProfile[] {
  const cliValue = extractToolsCliArg(argv)
  return parseToolsetProfiles(cliValue ?? env.MOBILE_DEBUG_MCP_TOOLS)
}

export function filterToolDefinitions(tools: readonly Tool[], profiles: readonly ToolsetProfile[]): Tool[] {
  if (profiles.includes('all')) return [...tools]
  return tools.filter(tool => isToolInProfiles(tool.name, profiles))
}
