import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import type { SchemaOutput } from '@modelcontextprotocol/sdk/server/zod-compat.js'
import {
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ReadResourceRequestSchema,
  ListToolsRequestSchema,
  CallToolRequestSchema
} from '@modelcontextprotocol/sdk/types.js'

import { getDefaultResponseMode, parseDefaultResponseMode, type ResponseMode } from './contracts/execution-controls.js'
import { wrapResponse } from './server/common.js'
import { applyDefaultResponseMode, toolDefinitions } from './server/tool-definitions.js'
import { handleToolCall } from './server/handlers/tool-handlers.js'
import { withBenchmarkRequest, benchmarkStage } from './utils/benchmark-metrics.js'

export { wrapResponse, toolDefinitions, handleToolCall }
export type CreateServerOptions = { defaultResponseMode?: ResponseMode }

export const serverInfo = {
  name: 'mobile-debug-mcp',
  version: '0.40.2'
}

export function createServer(options?: CreateServerOptions) {
  const defaultResponseMode = options?.defaultResponseMode !== undefined
    ? parseDefaultResponseMode(options.defaultResponseMode)
    : getDefaultResponseMode()
  const activeTools = applyDefaultResponseMode(toolDefinitions, defaultResponseMode)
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
    const operation = () => handleToolCall(name, args as Record<string, unknown>, extra.signal)
    return withBenchmarkRequest(name, () => name.startsWith('expect_') || name.startsWith('wait_for_')
      ? benchmarkStage(name.startsWith('expect_') ? 'assertion_ms' : 'wait_ms', operation) : operation())
  })

  return server
}
