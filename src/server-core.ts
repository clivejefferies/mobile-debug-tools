import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import type { SchemaOutput } from '@modelcontextprotocol/sdk/server/zod-compat.js'
import {
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ReadResourceRequestSchema,
  ListToolsRequestSchema,
  CallToolRequestSchema
} from '@modelcontextprotocol/sdk/types.js'

import { getDefaultResponseMode, parseDefaultResponseMode, withDefaultResponseMode, type ResponseMode } from './contracts/execution-controls.js'
import { wrapResponse } from './server/common.js'
import { applyDefaultResponseMode, toolDefinitions } from './server/tool-definitions.js'
import { filterToolDefinitions, findProfilesForTool, parseToolsetProfiles } from './server/toolsets.js'
import { handleToolCall } from './server/handlers/tool-handlers.js'
import { withBenchmarkRequest, benchmarkStage } from './utils/benchmark-metrics.js'

export { wrapResponse, toolDefinitions, handleToolCall }
export type CreateServerOptions = { tools?: string | readonly string[]; defaultResponseMode?: ResponseMode }

export const serverInfo = {
  name: 'mobile-debug-mcp',
  version: '0.41.0'
}

export function createServer(options?: CreateServerOptions) {
  const defaultResponseMode = options?.defaultResponseMode !== undefined
    ? parseDefaultResponseMode(options.defaultResponseMode)
    : getDefaultResponseMode()
  const profiles = parseToolsetProfiles(options?.tools)
  const activeTools = applyDefaultResponseMode(filterToolDefinitions(toolDefinitions, profiles), defaultResponseMode)
  const allToolNames = new Set(toolDefinitions.map(tool => tool.name))
  const activeToolNames = new Set(activeTools.map(tool => tool.name))

  const server = new Server(
    serverInfo,
    {
      capabilities: {
        resources: {},
        tools: {}
      }
    }
  )

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: []
  }))

  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: []
  }))

  server.setRequestHandler(ReadResourceRequestSchema, async () => ({
    contents: []
  }))

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: activeTools
  }))

  server.setRequestHandler(CallToolRequestSchema, async (request: SchemaOutput<typeof CallToolRequestSchema>, extra) => {
    const { name, arguments: args } = request.params
    if (!activeToolNames.has(name) && allToolNames.has(name)) {
      const enabling = findProfilesForTool(name).join(', ')
      return {
        ...wrapResponse({
          error: {
            tool: name,
            code: 'TOOL_DISABLED',
            message: `Tool "${name}" is disabled by active toolset profile(s) [${profiles.join(', ')}]. Enable it with --tools=${enabling} (or --tools=all).`
          }
        }),
        isError: true
      }
    }
    const operation = () => withDefaultResponseMode(defaultResponseMode, () => handleToolCall(name, args as Record<string, unknown>, extra.signal))
    return withBenchmarkRequest(name, () => name.startsWith('expect_') || name.startsWith('wait_for_')
      ? benchmarkStage(name.startsWith('expect_') ? 'assertion_ms' : 'wait_ms', operation) : operation())
  })

  return server
}
