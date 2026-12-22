# Spec: Toolset Profiles, Description Tightening & Schema Size Budget

- **Intent:** [intent.md](intent.md)
- **Issue:** [clivejefferies/mobile-debug-tools#127](https://github.com/clivejefferies/mobile-debug-tools/issues/127)
- **Status:** Accepted under user delegation (2026-12-21)

## 1. Toolset profiles & configuration

Introduce a small, pure module `src/server/toolsets.ts` defining named toolset profiles:

| Profile | Tools | Count |
| --- | --- | ---: |
| `all` (default) | All registered tools | 57 |
| `debugger` | `get_debugger_capabilities`, `attach_debugger`, `get_debugger_state`, `set_debugger_breakpoint`, `remove_debugger_breakpoint`, `wait_for_debugger_event`, `get_debugger_stack`, `get_debugger_locals`, `step_debugger`, `resume_debugger`, `detach_debugger` | 11 |
| `traces` | `get_system_trace_capabilities`, `start_system_trace`, `get_system_trace_status`, `stop_system_trace`, `cancel_system_trace` | 5 |
| `network` | `get_network_activity`, `start_http_trace`, `get_http_trace`, `stop_http_trace` | 4 |
| `core` | Every other tool (app lifecycle/build/install, device/system status, logs/log streams, screenshots, UI tree/screen/fingerprint/snapshot, waits, asserts, targeting & input, `classify_action_outcome`, `run_journey`, `get_interaction_diagnostics`, `get_app_readiness`, `wait_for_app_ready`) | 37 |

**Configuration interface:**
- CLI flag: `--tools=<csv>` or `--tools <csv>` (e.g., `--tools=core`, `--tools=core,network`).
- Environment variable: `MOBILE_DEBUG_MCP_TOOLS=<csv>`.
- Precedence: CLI flag overrides env var; omitting both (or empty/whitespace-only) defaults to `all`.
- Composition: comma-separated tokens are trimmed, lowercased, and deduplicated; `all` anywhere in the list selects all 57 tools.
- Tool ordering in `ListTools` preserves the canonical order from `toolDefinitions`.
- **Fail-fast validation:** unknown profile tokens throw a descriptive startup error listing valid profile names (`all`, `core`, `debugger`, `traces`, `network`), and `src/server.ts` exits non-zero.

## 2. Server filtering & disabled tool calls

- `createServer(options?: { tools?: string[] | string })` resolves the active toolset once at server creation (defaulting to `all` when omitted).
- `ListTools` returns only tools in the active toolset.
- `CallTool`: if a client calls a tool that exists in `toolDefinitions` but is excluded from the active toolset, return an MCP error response (`isError: true`) with structured JSON `{ error: { tool, code: 'TOOL_DISABLED', message } }` naming the active profiles and the profile(s) that enable the tool. Unknown tools continue to behave identically (`handleToolCall` throws `Unknown tool: <name>`).
- `handleToolCall` itself remains unchanged for backward compatibility with direct callers and existing unit tests.
- No runtime tool behavior, handler semantics, or `inputSchema` validation rules change.

## 3. Description tightening & deduplication

In `src/server/tool-definitions.ts`, tighten the five repeated injected boilerplate paragraphs while preserving every contract guarantee and existing regex assertion in `test/unit/server/contract.test.ts`:

- **`requireReady` (2 tools):** concise single sentence keeping `requireReady=true`, settled UI readiness, single timeout budget, and unchanged default semantics.
- **`get_ui_tree` (1 tool):** concise sentence keeping `snapshot_session_id`, `snapshot_revision`, and compact error caveat.
- **`run_journey` (1 tool):** concise sentence keeping tap-only `expectedState`, blocking on failure, diagnostics ref in compact mode, and stopping subsequent steps.
- **Conditional input `expectedState` (6 tools):** concise paragraph keeping `{ snapshotSessionId, snapshotRevision, timeoutMs? }`, same explicit `platform`/`deviceId`, fresh UI-tree check even with verification disabled, `PRECONDITION_FAILED`/`PRECONDITION_UNAVAILABLE` meaning no input dispatched, `get_interaction_diagnostics` reference, and non-atomicity with OS input delivery.
- **Compact results (8 tools):** concise sentence keeping byte-budget summary, `get_interaction_diagnostics` session_id/result_id without replay, and unchanged debug output.
- **`device_readiness` (11 tools):** concise sentence keeping timestamped blocker evidence, Android power/keyguard vs iOS unknown/unsupported, dispatch ≠ readiness, and no automatic unlock/wake.
- **Evidence correlation `actionRef` (7 tools):** concise sentence keeping acquisition intervals/freshness, optional same-session/device `actionRef`, independent fallback, and device-vs-host clock note.

Update `test/fixtures/contracts/tool-definitions.json` deliberately to match the tightened descriptions (tool order, names, defaults, and `inputSchema` shapes remain byte-for-byte identical).

## 4. Schema size budget check

Add a unit test `test/unit/server/tool_schema_budget.test.ts` (included in `test/unit/index.ts` automatically or wired per repo convention) that:
1. Computes compact JSON byte length (`Buffer.byteLength(JSON.stringify(tools))`) for `all` and each profile (`core`, `debugger`, `traces`, `network`).
2. Logs a one-line summary of compact bytes and approximate tokens (`Math.ceil(bytes / 4)`) per profile.
3. Enforces a hard ceiling on `all` set with reasonable headroom above the post-tightening size (updated after measuring the exact tightened byte count — strictly lower than the 90,893 B baseline).
4. Enforces that `core` is strictly smaller than `all`.

## 5. Security, platform & compatibility notes

- Platform-agnostic (applies equally to Android and iOS tool registrations).
- No subprocess, credential, or device-state changes.
- Fully backward compatible: default startup with no flag/env registers all 57 tools with identical schemas and defaults.

## 6. Acceptance criteria

1. `--tools=core`, `--tools=debugger`, `--tools=traces`, `--tools=network`, comma-separated combinations, and `MOBILE_DEBUG_MCP_TOOLS` filter `ListTools` to the exact specified tools.
2. CLI `--tools` overrides `MOBILE_DEBUG_MCP_TOOLS`; invalid profile names fail fast with a clear error.
3. Calling a disabled tool over MCP returns `isError: true` with `TOOL_DISABLED`.
4. Default `all` compact schema footprint is measurably below 90,893 bytes, with `inputSchema` shapes/defaults and tool ordering unchanged.
5. `tool_schema_budget.test.ts` reports per-profile sizes and enforces the ceiling.
6. `npm run verify` passes (lint, build, unit tests, agent-plugin check).
