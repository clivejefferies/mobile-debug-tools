# Spec: Configurable Default `responseMode`

- **Intent:** [intent.md](intent.md)
- **Status:** Approved within delegated intent decisions on 2026-12-22.

## Behaviour & Contracts

### Configuration Resolution

- Supported values: `compact`, `debug` (case-insensitive, trimmed).
- Precedence: `--default-response-mode` CLI flag > `MCP_DEFAULT_RESPONSE_MODE` environment variable > built-in default `'debug'`.
- Only absent (`undefined`) values fall back to `'debug'`; explicitly empty/whitespace-only values fail fast.
- Missing CLI value (`--default-response-mode` with no following value or followed by another `--` flag) or invalid value throws an explicit error listing valid values (`compact, debug`), causing `src/server.ts` to log to stderr and exit with code `1`.

### Affected Tools

The configured server default applies to the 8 compact-interaction action tools that expose `responseMode` with default `'debug'`:
- `start_app`
- `restart_app`
- `tap`
- `tap_element`
- `swipe`
- `scroll_to_element`
- `type_text`
- `press_back`

Unaffected tools:
- `run_journey` and `get_http_trace` keep their existing `'compact'` default.
- `get_ui_tree` and debugger tools keep their existing `'debug'` default.

### Runtime & Schema Semantics

1. **`interactionControls(args, fallbackDefault?)`** in `src/contracts/execution-controls.ts`:
   - Resolves `responseMode` as explicit `args.responseMode` if present, otherwise `fallbackDefault ?? getDefaultResponseMode()`.
   - Rejects non-string or invalid `args.responseMode` with `INVALID_ARGUMENT` as before.
2. **`finalizeCompactInteraction(name, args, response, fallbackDefault?)`** in `src/server/handlers/compact-interaction.ts`:
   - Uses `args.responseMode ?? (name === 'run_journey' ? 'compact' : (fallbackDefault ?? getDefaultResponseMode()))`.
   - When effective mode is `'compact'`, applies the existing byte-budgeted compaction and `interactionDiagnostics.retain(...)` without changing compact payload structure.
3. **`start_app` / `restart_app` timeout bounding** in `src/server/handlers/manage.ts`:
   - Uses `controls.responseMode` instead of checking raw `args.responseMode === undefined` so that when the effective default is `'compact'`, `start_app` and `restart_app` behave consistently with an explicit `responseMode: 'compact'` call (bounded dispatch timeout). When effective mode is `'debug'` and `verificationMode === 'full'` and no `actionTimeoutMs` is given, existing unbounded adapter budgets remain unchanged.
4. **`listTools` schema reflection** in `src/server-core.ts` / `src/server/tool-definitions.ts`:
   - `applyDefaultResponseMode(tools, mode)` returns tool definitions with `inputSchema.properties.responseMode.default` set to `mode` for the 8 action tools without mutating the exported `toolDefinitions` constant.
   - When `mode === 'debug'`, returned tool definitions are structurally identical to `toolDefinitions`.
5. **Startup & server options**:
   - `createServer(options?: { defaultResponseMode?: ResponseMode })` validates and applies the configured default (falling back to `getDefaultResponseMode()` / `'debug'`).
   - `src/server.ts` calls `resolveDefaultResponseModeConfig()`, sets the module default via `setDefaultResponseMode(mode)`, and passes `{ defaultResponseMode: mode }` to `createServer(...)`.

### Acceptance Criteria

1. Unset env and CLI flag resolve to `'debug'`; `toolDefinitions` fixture parity is unchanged.
2. `MCP_DEFAULT_RESPONSE_MODE=compact` resolves to `'compact'`; `--default-response-mode=debug` overrides env; `--default-response-mode compact` (space-separated) is supported.
3. Invalid values (e.g. `verbose`) and missing `--default-response-mode` value fail fast with an error mentioning `compact, debug`.
4. With default `'compact'`, omitted `responseMode` on an action tool produces compact output with `diagnostics`, and explicit `responseMode: 'debug'` returns full debug output.
5. With default `'debug'`, omitted `responseMode` returns debug output, and explicit `responseMode: 'compact'` returns compact output.
6. `listTools` reflects the configured default on the 8 action tools without mutating `toolDefinitions` or changing `run_journey`.
7. `README.md` and `docs/tools/compact-interactions.md` document the new option.

## Compatibility & Risks

- Fully backward-compatible: default remains `'debug'`.
- Security/privacy: no new data exposure; existing `compact-interactions.md` note that compact mode is not redaction still applies.
