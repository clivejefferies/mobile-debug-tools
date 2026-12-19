# Plan 044 — Session-scoped HTTPS inspection (`start_http_trace` / `get_http_trace` / `stop_http_trace`)

- **Intent**: [intent.md](intent.md) (approved `"yeh"`, 2026-12-19)
- **Spec**: [spec.md](spec.md) (approved `"yes"`, 2026-12-19)
- **Prior art**: Commit `2901b48` (`043` feasibility assessment & fixtures)

## Affected files and modules

- `src/contracts/http-trace.ts` — shared types, option validation, filter validation, and bounds constants
- `src/observe/network/http-trace/redact.ts` — URL, header, inline-secret, and bounded body redaction
- `src/observe/network/http-trace/session.ts` — `HttpTraceSession`, ring buffer, filtering, non-causal `actionRef` association, and `MCP_HTTP_INSTRUMENTATION` parser
- `src/observe/network/http-trace/ca.ts` — 15-minute ephemeral OpenSSL CA & leaf cert minting + secure destroy
- `src/observe/network/http-trace/proxy.ts` — zero-dependency Node `node:http`/`node:tls` `CONNECT` MITM proxy (`listenTcp` and sandbox-safe `duplexPair()`)
- `src/observe/network/http-trace/setup.ts` — structured `setup_guidance` snippets and failure diagnostic hints
- `src/observe/network/http-trace/manager.ts` — `HttpTraceManager` (`start`, `get`, `stop`, `shutdown`), device isolation, Android `adb reverse`/`http_proxy`, iOS `simctl keychain`, and `instrumentation` log ingestion
- `src/server/definitions/observe.ts`, `src/server/handlers/observe.ts`, `src/server/handlers/tool-handlers.ts`, `src/server.ts` — MCP tool registration, dispatch, and shutdown cleanup
- `test/fixtures/contracts/tool-definitions.json` — public tool-definition compatibility baseline
- `test/unit/observe/http-trace.test.ts` — unit tests for contracts, redaction, bounds, conflict guards, manager lifecycle, filtering, and offline TLS MITM via `duplexPair()`
- `test/device/automated/observe/http-trace.smoke.ts` — opt-in live MCP stdio end-to-end test (`MCP_HTTP_TRACE_ANDROID_DEVICE`, `MCP_HTTP_TRACE_IOS_DEVICE`)
- `docs/tools/observe.md`, `docs/tools/TOOLS.md`, `agent-plugin/skills/mobile-debug-mcp/SKILL.md`, `docs/CHANGELOG.md`

## Implementation checklist

- [x] 1. Implement `src/contracts/http-trace.ts` and `src/observe/network/http-trace/` modules within `docs/code-structure.md` limits.
- [x] 2. Register `start_http_trace`, `get_http_trace`, and `stop_http_trace` in server definitions, handlers, `tool-handlers.ts`, and `src/server.ts` shutdown.
- [x] 3. Update `test/fixtures/contracts/tool-definitions.json`.
- [x] 4. Add `test/unit/observe/http-trace.test.ts` and `test/device/automated/observe/http-trace.smoke.ts`.
- [x] 5. Update `docs/tools/observe.md`, `docs/tools/TOOLS.md`, `agent-plugin/skills/mobile-debug-mcp/SKILL.md`, `npm run sync:agent-plugin`, and `docs/CHANGELOG.md`.
- [x] 6. Run `npm run verify` and live MCP stdio checks on `emulator-5554` and booted `iPhone 17 Pro` Simulator.

## Acceptance criteria verification mapping

| Criterion | Check | Status |
| --- | --- | --- |
| 1. Tool registration & parity | `tool_definitions_parity.test.ts` + `http-trace.test.ts` | **Pass** |
| 2. Pre-persistence redaction & bounds | `test/unit/observe/http-trace.test.ts` | **Pass** |
| 3. Isolation & conflict guards | `test/unit/observe/http-trace.test.ts` | **Pass** |
| 4. Live Android & iOS Simulator MCP flow | `http-trace.smoke.ts` (`android` instrumentation + `ios` proxy via MCP stdio; Android `proxy` & iOS `instrumentation` verified via Spec 043 feasibility runner, unrun in `http-trace.smoke.ts`) | **Partial** |
| 5. Docs, plugin sync, and `npm run verify` | `npm run sync:agent-plugin` + `npm run check:agent-plugin` + `npm run verify` | **Pass** |

## Verification results — 2026-12-19

- `npx tsx test/unit/observe/http-trace.test.ts`: **PASS** (contracts, redaction, bounds, filtering, conflict guards, concurrency reservation, cleanup retries, PID scoping, `actionRef` resolution, IPv6/prototype-key proxy guards, offline `createCompatibleDuplexPair()` TLS MITM, MCP handler dispatch).
- `npx tsx test/unit/quality/agent-plugin-export.test.ts` & `npx tsx test/unit/server/tool_definitions_parity.test.ts`: **PASS** (57 tools).
- `MCP_HTTP_TRACE_ANDROID_DEVICE=emulator-5554 MCP_HTTP_TRACE_IOS_DEVICE=F9243BAF-62A8-4990-8A99-17F527F56FDA npx tsx test/device/automated/observe/http-trace.smoke.ts`: **PASS**
  - `Android HTTP trace smoke (instrumentation via MCP): PASS` (including `stop_http_trace` cleanup assertions)
  - `iOS Simulator HTTP trace smoke (proxy via MCP): PASS` (using `127.0.0.1.nip.io` so CFNetwork routes through `connectionProxyDictionary`, with `NODE_EXTRA_CA_CERTS` trusting the test origin CA; `scutil --proxy` untouched; `ca_destroyed: true`)
  - Unrun in `http-trace.smoke.ts`: live MCP `start_http_trace` Android `proxy` mode and iOS `instrumentation` mode (their underlying platform flows were verified in Spec 043 `http-inspection.feasibility.test.ts`).
