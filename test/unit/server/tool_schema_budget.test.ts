import assert from 'node:assert/strict'
import { toolDefinitions } from '../../../src/server/tool-definitions.js'
import { filterToolDefinitions, VALID_TOOLSET_PROFILES } from '../../../src/server/toolsets.js'

// Hard ceiling for the default compact JSON payload (bytes).
// Pre-#127 baseline was 90,893 B; post-tightening is 86,086 B.
const ALL_TOOLS_BYTE_BUDGET = 86500

const sizes = new Map<string, { tools: number; bytes: number; approxTokens: number }>()
for (const profile of VALID_TOOLSET_PROFILES) {
  const subset = filterToolDefinitions(toolDefinitions, [profile])
  const bytes = Buffer.byteLength(JSON.stringify(subset))
  sizes.set(profile, { tools: subset.length, bytes, approxTokens: Math.ceil(bytes / 4) })
}

const summary = [...sizes.entries()]
  .map(([profile, stat]) => `${profile}=${stat.bytes}B/~${stat.approxTokens}tok(${stat.tools})`)
  .join(' ')
console.log(`Schema footprint: ${summary}`)

const allBytes = sizes.get('all')!.bytes
const coreBytes = sizes.get('core')!.bytes
assert.ok(
  allBytes <= ALL_TOOLS_BYTE_BUDGET,
  `Compact tool schema size ${allBytes} B exceeds budget ${ALL_TOOLS_BYTE_BUDGET} B`
)
assert.ok(
  coreBytes < allBytes,
  `core profile (${coreBytes} B) must be smaller than all (${allBytes} B)`
)

console.log(`PASS tool schema budget (${allBytes} B <= ${ALL_TOOLS_BYTE_BUDGET} B)`)
