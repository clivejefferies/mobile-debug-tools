# Plan 046: HTTP Trace Ergonomics, Redaction Precision & iOS Proxy Auto-Wiring

- **Intent:** [intent.md](./intent.md) (Approved 2026-12-19)
- **Spec:** [spec.md](./spec.md) (Approved 2026-12-19)

## Affected Files

1. `src/contracts/http-trace.ts` — `restartApp`, `includeHosts`, `excludeHosts`, `waitForMs`, `eventId`, `summaryOnly`, and `requestBodyByteLength`/`responseBodyByteLength` fields.
2. `src/observe/network/http-trace/redact.ts` — narrow `session` keys, recursive object redaction, broad header redaction (`token`/`secret`/`key`/`auth`/`cookie`).
3. `src/observe/network/http-trace/session.ts` — ingestion-time and query-time host filtering, listener-based `waitForMatchingEvent()`, `eventId` and `summaryOnly` projection.
4. `src/observe/network/http-trace/lifecycle.ts` & `manager.ts` — `getActiveProxyPort()`, async `getAsync()` for `waitForMs`, already-running Android warning, `NO_EVENTS_CHECK_APP_RESTART` hint.
5. `src/server/handlers/observe.ts` & `src/server/definitions/observe.ts` — wire `restartApp` (via `restartAppHandler`), async `getAsync`, and schema updates.
6. `src/utils/ios/utils.ts` & `src/manage/ios.ts` — optional `env` on `execCommand`, auto-inject `SIMCTL_CHILD_MCP_HTTP_PROXY` in `iOSManage.startApp` (inherited by `restartApp`).
7. `test/fixtures/contracts/tool-definitions.json`, `docs/tools/observe.md`, `agent-plugin/skills/mobile-debug-mcp/SKILL.md` (+ synced copies), `docs/CHANGELOG.md`.
8. `test/unit/observe/http-trace-ergonomics.test.ts` — unit tests covering AC1–AC4.

## Verification Mapping

| AC | Check | Command |
| --- | --- | --- |
| AC1 | Unit tests: `data.session` preserved, inner secrets & `sessionId` redacted, `firebase-instance-id-token` redacted | `npx tsx test/unit/observe/http-trace-ergonomics.test.ts` |
| AC2 | Unit tests: `restartApp` validation & invocation, already-running warning, 0-event `NO_EVENTS_CHECK_APP_RESTART` hint | `npx tsx test/unit/observe/http-trace-ergonomics.test.ts` |
| AC3 | Unit tests: ingestion/query host filtering, `waitForMs` early wakeup & timeout, `summaryOnly` & `eventId` | `npx tsx test/unit/observe/http-trace-ergonomics.test.ts` |
| AC4 | Unit tests: `getActiveProxyPort` + iOS `execCommand` env injection without mutating `process.env` | `npx tsx test/unit/observe/http-trace-ergonomics.test.ts` |
| AC5 | Full verify + live Android emulator check (`emulator-5554`: `restartApp`, `excludeHosts`, `waitForMs`, `summaryOnly`) | `npm run verify` + live check |

## Results

- **`npm run verify`**: **PASS** (`eslint`, `check:quality`, `check:architecture` across 869 edges with 0 cycles, `tsc`, all `test/unit/**/*.test.ts` including `http-trace-ergonomics.test.ts` and `tool_definitions_parity.test.ts`, and `check:agent-plugin`).
- **Live Android emulator (`emulator-5554`, Android 17) + iOS Simulator (`0B7F16BC-D09B-431B-8B72-14ED47437E42` iOS 26.4 disposable clone)**: **PASS**
  - Android ergonomics check: `excludeHosts`, `waitForMs: 300` -> `waited_ms: 301`, `summaryOnly: true`, `diagnostic_hint: "NO_EVENTS_CHECK_APP_RESTART"`, clean teardown (`proxy_restored: true`, `reverse_removed: true`, `warnings: []`).
  - `test/device/automated/observe/http-trace.smoke.ts`: Android instrumentation **PASS** and iOS Simulator proxy **PASS** — verifying `start_app` auto-injecting `SIMCTL_CHILD_MCP_HTTP_PROXY` (without manual `MCP_HTTP_PROXY` config) and `get_http_trace({ waitForMs: 12000 })` capturing decrypted `201` with redacted headers and clean teardown.
