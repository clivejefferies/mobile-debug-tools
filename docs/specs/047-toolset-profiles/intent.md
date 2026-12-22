# Intent: Reduce MCP Tool-Schema Token Footprint with Toolset Profiles

- **Originator:** Clive Jefferies (GitHub issue [#127](https://github.com/clivejefferies/mobile-debug-tools/issues/127))
- **Date:** 2026-12-21
- **Status:** Approved by user on 2026-12-21 ("im not sure which is best,, i will trust your judgement" — delegated open decisions to agent judgement)

## Problem

All 57 registered MCP tools serialize to 90,893 bytes (~90.7 KB / ~22.7K tokens) compact JSON in `test/fixtures/contracts/tool-definitions.json` (144,578 bytes pretty-printed): 40,525 bytes in descriptions and 46,407 bytes in `inputSchema`. MCP clients that do not lazy-load schemas pay this token cost upfront on every turn.

`src/server/tool-definitions.ts` appends repeated boilerplate paragraphs to many tools:

- Conditional input paragraph on 6 tools
- Compact results paragraph on 8 tools
- Device readiness paragraph on 11 tools
- Evidence correlation paragraph on 7 tools
- `requireReady` paragraph on 2 tools

The largest individual schemas are `run_journey` (5,866 B), `tap_element` (5,173 B), `long_press` (4,302 B), `swipe` (4,077 B), `tap` (3,865 B), `type_text` (3,833 B), and `press_back` (3,677 B).

## Desired Outcome

1. Add optional toolset/profile filtering (e.g., `--tools=core`, `--tools=debugger`, `--tools=traces`, `--tools=network`, defaulting to `all` for backward compatibility) so clients can register a smaller tool subset.
2. Tighten and deduplicate repeated boilerplate text injected into tool descriptions while preserving contract clarity.
3. Add a unit/CI metric or soft budget check tracking compact serialized schema size.

**Affected platforms & clients:** Android and iOS tool definitions (server-level change, platform-agnostic); all MCP clients connecting over stdio, especially those without lazy schema loading.

**Success criteria:**
- Server starts with a smaller filtered tool subset without breaking default `all` behavior.
- Default compact schema footprint is measurably reduced below 90,893 bytes.

## Constraints & Exclusions

- Default behavior (`all` tools registered) remains backward compatible.
- No changes to runtime tool behavior, handler semantics, or `inputSchema` validation rules beyond description tightening and registration filtering.
- Do not silently drop tools from the default set.

## Open Questions

1. **Profile configuration interface:** Should filtering support only `--tools=...` (comma-separated CLI flag), or also an environment variable (e.g., `MOBILE_DEBUG_MCP_TOOLS`)?
2. **Toolset profiles and membership:** Which named profiles do you want (`core`, `debugger`, `traces`, `network`, `all`, others?) and should `core` exclude only specialized groups (debugger, system traces, HTTP traces) or also niche tools like `run_journey` / `build_app` / `get_interaction_diagnostics`?
3. **Calls to disabled tools:** When a client calls a tool excluded by the active profile, should the server reject it as unknown/disabled (standard MCP error) or still dispatch it?
4. **Schema budget check:** Should the CI/unit check be a soft report (always passes, prints byte/token totals) or a hard ceiling (fails above a target byte threshold)?
