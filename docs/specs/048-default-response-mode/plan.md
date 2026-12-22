# Plan: Configurable Default `responseMode`

- **Intent:** [intent.md](intent.md)
- **Spec:** [spec.md](spec.md)

## Files to Modify / Add

- `src/contracts/execution-controls.ts` — config parser, CLI extractor, env resolver, module default getter/setter, updated `interactionControls`
- `src/server/tool-definitions.ts` — export `compactActionResponseModeTools` set and `withDefaultResponseMode(tools, mode)` helper
- `src/server/handlers/compact-interaction.ts` — use `getDefaultResponseMode()` (with optional override parameter)
- `src/server/handlers/manage.ts` — use `controls.responseMode` for timeout bounding consistency
- `src/server-core.ts` — accept optional `CreateServerOptions` (`defaultResponseMode`), apply default to `ListTools` response
- `src/server.ts` — resolve config at startup, fail fast on invalid value, pass to `createServer`
- `test/unit/server/default-response-mode.test.ts` — self-running `tsx` unit tests covering parsing, precedence, invalid values, schema reflection, and action/compaction override behaviour
- `docs/tools/compact-interactions.md` & `README.md` — document `MCP_DEFAULT_RESPONSE_MODE` and `--default-response-mode`

## Checklist

- [x] Create branch `feat/default-response-mode-130` from `main`
- [x] Write `intent.md`, `spec.md`, `plan.md`
- [x] Implement config helpers in `src/contracts/execution-controls.ts`
- [x] Wire `tool-definitions.ts`, `compact-interaction.ts`, `manage.ts`, `server-core.ts`, `server.ts`
- [x] Add unit tests in `test/unit/server/default-response-mode.test.ts`
- [x] Update `docs/tools/compact-interactions.md` and `README.md`
- [x] Run `npm run verify` and record actual results

## Verification Mapping

| Criterion | Check |
| --- | --- |
| 1–3. Config parsing, precedence, invalid values | `test/unit/server/default-response-mode.test.ts` |
| 4–5. Action & compact override behaviour | `test/unit/server/default-response-mode.test.ts` + existing `compact-interaction.test.ts` & `interaction_modes.test.ts` |
| 6. `listTools` schema reflection & fixture parity | `test/unit/server/default-response-mode.test.ts` + `tool_definitions_parity.test.ts` |
| 7. Docs aligned | Manual diff review |
| Full repo checks | `npm run verify` |

## Results

- `npm run verify`: **PASS** (exit 0, 3m9s) — ESLint, `check:quality` (PASS), `check:architecture` (PASS, 4 rules / 874 edges), `tsc` build, all unit tests including `server/default-response-mode.test.ts` and `server/tool_definitions_parity.test.ts`, and `check:agent-plugin` (in sync).
- Note: `src/contracts/execution-controls.ts` extracted `resolveResponseMode` so `interactionControls` stays within the complexity ceiling of 20.
- Device tests (`npm run test:device`): unrun (pure server-level config/schema routing change; no native adapter or device interaction logic changed).
