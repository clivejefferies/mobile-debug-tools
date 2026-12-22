# Intent: Configurable Default `responseMode`

- **Originator:** Clive Jefferies (GitHub issue [#130](https://github.com/clivejefferies/mobile-debug-tools/issues/130))
- **Date:** 2026-12-22
- **Status:** Approved by user on 2026-12-22 ("i will take your guidance on 1-3, for 4 create a new branch from main.")

## Problem

Action tools default to `responseMode: "debug"` in `src/server/tool-definitions.ts` and `src/contracts/execution-controls.ts`. Clients that want byte-budgeted compact summaries (with `get_interaction_diagnostics` for full on-demand retrieval without replaying input) must pass `responseMode: "compact"` on every call.

## Desired Outcome

1. Add a server-level configuration option (`MCP_DEFAULT_RESPONSE_MODE=compact|debug` and `--default-response-mode=compact|debug`) so users and clients can opt into compact responses globally without specifying `responseMode` on every call.
2. Per-call `responseMode` always overrides the server default.
3. Preserve existing built-in default behaviour (`debug` for action tools, `compact` for `run_journey`) until an explicit decision is made to flip the default.
4. Document the configuration in `README.md` and `docs/tools/compact-interactions.md`.

**Affected platforms & clients:** Platform-agnostic (Android and iOS); all MCP clients connecting over stdio.

**Success criteria:**
- Setting `MCP_DEFAULT_RESPONSE_MODE=compact` or `--default-response-mode=compact` causes omitted `responseMode` on the 8 action tools to return compact byte-budgeted responses with `diagnostics` references.
- Passing `responseMode: "debug"` or `responseMode: "compact"` on an individual call overrides the configured server default.
- Leaving the option unset keeps exact backward-compatible defaults and tool schema fixture parity.

## Constraints & Exclusions

- Do not flip the built-in default from `debug` to `compact` in this change.
- Do not alter `run_journey`, `get_http_trace`, `get_ui_tree`, or debugger tool defaults.
- Fail fast at startup on invalid configuration values.

## Resolved Decisions

1. **Interface:** Support `--default-response-mode=compact|debug` (CLI takes precedence) and `MCP_DEFAULT_RESPONSE_MODE=compact|debug` (env).
2. **Scope:** Apply to the 8 compact-interaction action tools (`start_app`, `restart_app`, `tap`, `tap_element`, `swipe`, `scroll_to_element`, `type_text`, `press_back`).
3. **Invalid values & schema reflection:** Fail fast at startup on invalid values; reflect the effective default in `listTools` `inputSchema.properties.responseMode.default`.
4. **Branch:** Branched from `main` (`feat/default-response-mode-130`).
