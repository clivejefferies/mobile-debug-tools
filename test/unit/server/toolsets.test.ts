import assert from 'node:assert/strict'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { createServer, toolDefinitions } from '../../../src/server-core.js'
import {
  SPECIALIZED_TOOLSETS,
  VALID_TOOLSET_PROFILES,
  extractToolsCliArg,
  filterToolDefinitions,
  findProfilesForTool,
  parseToolsetProfiles,
  resolveToolsetConfig
} from '../../../src/server/toolsets.js'

// Helper to invoke registered request handlers on an MCP Server without a transport.
function getHandler(server: ReturnType<typeof createServer>, method: string) {
  const handlers = (server as unknown as { _requestHandlers: Map<string, (req: unknown, extra: unknown) => Promise<unknown>> })._requestHandlers
  const handler = handlers.get(method)
  assert.ok(handler, `Missing handler for ${method}`)
  return handler
}

async function run() {
  // 1. Profile completeness: every tool belongs to exactly one non-'all' profile.
  const allNames = new Set(toolDefinitions.map(t => t.name))
  const seen = new Map<string, string>()
  for (const [profile, names] of Object.entries(SPECIALIZED_TOOLSETS)) {
    for (const name of names) {
      assert.ok(allNames.has(name), `Specialized profile "${profile}" references unknown tool "${name}"`)
      assert.ok(!seen.has(name), `Tool "${name}" appears in both "${seen.get(name)}" and "${profile}"`)
      seen.set(name, profile)
    }
  }
  const coreTools = filterToolDefinitions(toolDefinitions, ['core'])
  assert.equal(coreTools.length + seen.size, toolDefinitions.length)
  assert.equal(findProfilesForTool('tap_element')[0], 'core')
  assert.equal(findProfilesForTool('attach_debugger')[0], 'debugger')
  assert.equal(findProfilesForTool('start_system_trace')[0], 'traces')
  assert.equal(findProfilesForTool('start_http_trace')[0], 'network')

  // 2. Parsing & composition
  assert.deepEqual(parseToolsetProfiles(undefined), ['all'])
  assert.deepEqual(parseToolsetProfiles(''), ['all'])
  assert.deepEqual(parseToolsetProfiles('  '), ['all'])
  assert.deepEqual(parseToolsetProfiles('core'), ['core'])
  assert.deepEqual(parseToolsetProfiles(' CORE , network, core '), ['core', 'network'])
  assert.deepEqual(parseToolsetProfiles('core,all'), ['all'])
  assert.deepEqual(parseToolsetProfiles(['traces', 'debugger']), ['traces', 'debugger'])
  assert.throws(() => parseToolsetProfiles('core,bogus'), /Invalid toolset profile\(s\): bogus/)

  // 3. CLI & env precedence
  assert.equal(extractToolsCliArg([]), undefined)
  assert.equal(extractToolsCliArg(['--tools=core,network']), 'core,network')
  assert.equal(extractToolsCliArg(['--tools', 'debugger']), 'debugger')
  assert.throws(() => extractToolsCliArg(['--tools']), /Missing value for --tools/)
  assert.throws(() => extractToolsCliArg(['--tools', '--other']), /Missing value for --tools/)

  assert.deepEqual(resolveToolsetConfig([], {}), ['all'])
  assert.deepEqual(resolveToolsetConfig([], { MOBILE_DEBUG_MCP_TOOLS: 'traces' }), ['traces'])
  assert.deepEqual(resolveToolsetConfig(['--tools=core'], { MOBILE_DEBUG_MCP_TOOLS: 'traces' }), ['core'])
  assert.deepEqual(resolveToolsetConfig(['--tools=core,network'], {}), ['core', 'network'])

  // 4. Filter preserves canonical order
  const combined = filterToolDefinitions(toolDefinitions, ['network', 'debugger'])
  const expectedNames = toolDefinitions
    .map(t => t.name)
    .filter(n => SPECIALIZED_TOOLSETS.network.has(n) || SPECIALIZED_TOOLSETS.debugger.has(n))
  assert.deepEqual(combined.map(t => t.name), expectedNames)

  // 5. Server ListTools filtering and TOOL_DISABLED rejection
  const defaultServer = createServer()
  const defaultList = await getHandler(defaultServer, ListToolsRequestSchema.shape.method.value)({ method: 'tools/list' }, {}) as { tools: typeof toolDefinitions }
  assert.equal(defaultList.tools.length, toolDefinitions.length)

  const coreServer = createServer({ tools: 'core' })
  const dynamicProfiles: readonly string[] = ['core']
  assert.ok(createServer({ tools: dynamicProfiles }))
  const coreList = await getHandler(coreServer, ListToolsRequestSchema.shape.method.value)({ method: 'tools/list' }, {}) as { tools: typeof toolDefinitions }
  assert.equal(coreList.tools.length, coreTools.length)
  assert.ok(!coreList.tools.some(t => t.name === 'attach_debugger'))
  assert.ok(coreList.tools.some(t => t.name === 'tap_element'))

  const callHandler = getHandler(coreServer, CallToolRequestSchema.shape.method.value)
  const disabledResult = await callHandler(
    { method: 'tools/call', params: { name: 'attach_debugger', arguments: {} } },
    { signal: undefined }
  ) as { isError?: boolean; content: Array<{ text: string }> }
  assert.equal(disabledResult.isError, true)
  const payload = JSON.parse(disabledResult.content[0].text)
  assert.equal(payload.error?.code, 'TOOL_DISABLED')
  assert.match(payload.error?.message ?? '', /--tools=debugger/)

  // Unknown tool still rejects as before.
  await assert.rejects(
    () => callHandler({ method: 'tools/call', params: { name: 'does_not_exist', arguments: {} } }, { signal: undefined }),
    /Unknown tool: does_not_exist/
  )

  // Every valid profile produces a non-empty list.
  for (const profile of VALID_TOOLSET_PROFILES) {
    assert.ok(filterToolDefinitions(toolDefinitions, [profile]).length > 0, `Profile "${profile}" should not be empty`)
  }

  console.log('PASS toolset profiles unit tests')
}

run().catch(error => {
  console.error(error)
  process.exit(1)
})
