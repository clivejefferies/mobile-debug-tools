import assert from 'node:assert/strict'
import {
  extractDefaultResponseModeCliArg,
  getDefaultResponseMode,
  interactionControls,
  parseDefaultResponseMode,
  resolveDefaultResponseModeConfig,
  setDefaultResponseMode,
  withDefaultResponseMode
} from '../../../src/contracts/execution-controls.js'
import {
  applyDefaultResponseMode,
  compactActionResponseModeTools,
  toolDefinitions
} from '../../../src/server/tool-definitions.js'
import { finalizeCompactInteraction } from '../../../src/server/handlers/compact-interaction.js'
import { wrapResponse } from '../../../src/server/common.js'

function run() {
  // 1. Default and parsing (only undefined selects built-in default; empty/whitespace throw)
  assert.equal(getDefaultResponseMode(), 'debug')
  assert.equal(parseDefaultResponseMode(), 'debug')
  assert.throws(() => parseDefaultResponseMode(''), /compact, debug/)
  assert.throws(() => parseDefaultResponseMode('   '), /compact, debug/)
  assert.equal(parseDefaultResponseMode('compact'), 'compact')
  assert.equal(parseDefaultResponseMode('DEBUG'), 'debug')
  assert.equal(parseDefaultResponseMode(' Compact '), 'compact')
  assert.throws(() => parseDefaultResponseMode('verbose'), /compact, debug/)

  // 2. CLI arg extraction
  assert.equal(extractDefaultResponseModeCliArg([]), undefined)
  assert.equal(extractDefaultResponseModeCliArg(['--default-response-mode=compact']), 'compact')
  assert.equal(extractDefaultResponseModeCliArg(['--default-response-mode', 'compact']), 'compact')
  assert.equal(
    extractDefaultResponseModeCliArg(['--default-response-mode=compact', '--default-response-mode=debug']),
    'debug'
  )
  assert.throws(() => extractDefaultResponseModeCliArg(['--default-response-mode']), /compact, debug/)
  assert.throws(() => extractDefaultResponseModeCliArg(['--default-response-mode', '--other']), /compact, debug/)

  // 3. Precedence: CLI > env > default
  assert.equal(resolveDefaultResponseModeConfig([], {}), 'debug')
  assert.equal(resolveDefaultResponseModeConfig([], { MCP_DEFAULT_RESPONSE_MODE: 'compact' }), 'compact')
  assert.equal(
    resolveDefaultResponseModeConfig(['--default-response-mode=debug'], { MCP_DEFAULT_RESPONSE_MODE: 'compact' }),
    'debug'
  )
  assert.equal(
    resolveDefaultResponseModeConfig(['--default-response-mode', 'compact'], { MCP_DEFAULT_RESPONSE_MODE: 'debug' }),
    'compact'
  )
  assert.throws(() => resolveDefaultResponseModeConfig([], { MCP_DEFAULT_RESPONSE_MODE: 'invalid' }), /compact, debug/)
  assert.throws(() => resolveDefaultResponseModeConfig([], { MCP_DEFAULT_RESPONSE_MODE: '' }), /compact, debug/)
  assert.throws(() => resolveDefaultResponseModeConfig([], { MCP_DEFAULT_RESPONSE_MODE: '   ' }), /compact, debug/)
  assert.throws(
    () => resolveDefaultResponseModeConfig(['--default-response-mode='], { MCP_DEFAULT_RESPONSE_MODE: 'compact' }),
    /compact, debug/
  )

  // 3b. AsyncLocalStorage isolation for per-server defaults
  assert.equal(getDefaultResponseMode(), 'debug')
  assert.equal(withDefaultResponseMode('compact', () => getDefaultResponseMode()), 'compact')
  assert.equal(withDefaultResponseMode('compact', () => interactionControls({}).responseMode), 'compact')
  assert.equal(getDefaultResponseMode(), 'debug')

  // 4. Module default + interactionControls + per-call override
  const original = getDefaultResponseMode()
  try {
    setDefaultResponseMode('compact')
    assert.equal(getDefaultResponseMode(), 'compact')
    assert.equal(interactionControls({}).responseMode, 'compact')
    assert.equal(interactionControls({ responseMode: 'debug' }).responseMode, 'debug')
    assert.equal(interactionControls({ responseMode: 'compact' }).responseMode, 'compact')
    assert.equal(interactionControls({}, 'debug').responseMode, 'debug')
    assert.throws(() => interactionControls({ responseMode: 'invalid' }), /INVALID_ARGUMENT/)
    assert.throws(() => setDefaultResponseMode('invalid' as 'debug'), /compact, debug/)

    // 5. finalizeCompactInteraction respects server default & per-call override
    const sample = () => wrapResponse({
      action_id: 'a-1',
      action_type: 'tap',
      success: true,
      dispatch_started: true,
      evidence: { device: { platform: 'android', id: 'emu-1' } },
      extra_debug_field: 'x'.repeat(200)
    })

    const compactByDefault = JSON.parse(finalizeCompactInteraction('tap', {}, sample()).content[0].text!)
    assert.equal(compactByDefault.diagnostics?.available, true)
    assert.equal(compactByDefault.extra_debug_field, undefined)

    const debugOverride = JSON.parse(finalizeCompactInteraction('tap', { responseMode: 'debug' }, sample()).content[0].text!)
    assert.equal(debugOverride.extra_debug_field, 'x'.repeat(200))
    assert.equal(debugOverride.diagnostics, undefined)

    // long_press is outside the eight eligible tools and stays debug unless explicitly overridden
    const longPressDefault = JSON.parse(finalizeCompactInteraction('long_press', {}, wrapResponse({
      action_id: 'lp-1',
      action_type: 'long_press',
      success: true,
      dispatch_started: true,
      evidence: { device: { platform: 'android', id: 'emu-1' } },
      extra_debug_field: 'lp-debug'
    })).content[0].text!)
    assert.equal(longPressDefault.extra_debug_field, 'lp-debug')
    assert.equal(longPressDefault.diagnostics, undefined)

    const longPressCompact = JSON.parse(finalizeCompactInteraction('long_press', { responseMode: 'compact' }, wrapResponse({
      action_id: 'lp-2',
      action_type: 'long_press',
      success: true,
      dispatch_started: true,
      evidence: { device: { platform: 'android', id: 'emu-1' } },
      extra_debug_field: 'lp-debug'
    })).content[0].text!)
    assert.equal(longPressCompact.diagnostics?.available, true)
    assert.equal(longPressCompact.extra_debug_field, undefined)

    // run_journey keeps its own 'compact' default even when server default is 'debug'
    setDefaultResponseMode('debug')
    const journeyDefault = JSON.parse(finalizeCompactInteraction('run_journey', {}, wrapResponse({
      success: true,
      stopped_at_step_id: null,
      steps: [],
      extra_debug_field: 'y'
    })).content[0].text!)
    assert.equal(journeyDefault.diagnostics?.available, true)
    assert.equal(journeyDefault.extra_debug_field, undefined)

    const actionDefaultDebug = JSON.parse(finalizeCompactInteraction('tap', {}, sample()).content[0].text!)
    assert.equal(actionDefaultDebug.extra_debug_field, 'x'.repeat(200))

    const actionCompactOverride = JSON.parse(finalizeCompactInteraction('tap', { responseMode: 'compact' }, sample()).content[0].text!)
    assert.equal(actionCompactOverride.diagnostics?.available, true)
    assert.equal(actionCompactOverride.extra_debug_field, undefined)
  } finally {
    setDefaultResponseMode(original)
  }

  // 6. Schema reflection without mutating toolDefinitions
  const debugTools = applyDefaultResponseMode(toolDefinitions, 'debug')
  for (const name of compactActionResponseModeTools) {
    const tool = debugTools.find(t => t.name === name)!
    assert.equal((tool.inputSchema.properties!.responseMode as Record<string, unknown>).default, 'debug')
  }

  const compactTools = applyDefaultResponseMode(toolDefinitions, 'compact')
  for (const name of compactActionResponseModeTools) {
    const compactTool = compactTools.find(t => t.name === name)!
    const originalTool = toolDefinitions.find(t => t.name === name)!
    assert.equal((compactTool.inputSchema.properties!.responseMode as Record<string, unknown>).default, 'compact')
    assert.equal((originalTool.inputSchema.properties!.responseMode as Record<string, unknown>).default, 'debug')
  }
  const journeyTool = compactTools.find(t => t.name === 'run_journey')!
  assert.equal((journeyTool.inputSchema.properties!.responseMode as Record<string, unknown>).default, 'compact')
  const uiTreeTool = compactTools.find(t => t.name === 'get_ui_tree')!
  assert.equal((uiTreeTool.inputSchema.properties!.responseMode as Record<string, unknown>).default, 'debug')

  console.log('default-response-mode.test.ts passed')
}

run()
