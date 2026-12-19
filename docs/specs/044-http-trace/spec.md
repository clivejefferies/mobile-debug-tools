# Spec 044 — Session-scoped HTTPS inspection (`start_http_trace` / `get_http_trace` / `stop_http_trace`)

- **Intent**: [intent.md](intent.md) (approved by maintainer `"yeh"` on 2026-12-19)
- **Source**: [clivejefferies/mobile-debug-tools#85](https://github.com/clivejefferies/mobile-debug-tools/issues/85) · [Assessment 043](../043-http-inspection-feasibility/report.md)
- **Date**: 2026-12-19
- **Status**: Approved by maintainer reply `"yes"` in chat on 2026-12-19

## 1. Outcome and compatibility

Add three opt-in MCP tools—`start_http_trace`, `get_http_trace`, and `stop_http_trace`—backed by one shared capture, redaction, and session-registry core under `src/observe/network/http-trace/`.

- **Existing contract preserved**: `get_network_activity` stays unchanged. Zero new runtime dependencies in `package.json` (uses Node 22 `node:http`, `node:https`, `node:tls`, `node:crypto`, and system `openssl`).
- **Normal MCP use untouched**: Nothing starts, no proxy is configured, and no CA is generated unless `start_http_trace` is called.
- **Shutdown cleanup**: `src/server.ts` awaits `httpTraces.shutdown()` alongside `systemTraces.shutdown()` and `ToolsObserve.shutdownLogStreams({ finalExit: true })` so Android `http_proxy`, owned `adb reverse` rules, sockets, and ephemeral CA private keys are cleaned up on server exit.

## 2. MCP tool contracts

Registered in `src/server/definitions/observe.ts`, validated via `src/contracts/http-trace.ts`, dispatched in `src/server/handlers/observe.ts` and `src/server/handlers/tool-handlers.ts`. Update `test/fixtures/contracts/tool-definitions.json` to match the new tools.

### `start_http_trace`

Input schema:
- `platform`: `'android' | 'ios'` (required)
- `mode`: `'proxy' | 'instrumentation'` (default `'proxy'`)
- `deviceId`: `string` (optional; resolved explicitly via `resolveTargetDevice`)
- `appId`: `string` (optional; required when `mode === 'instrumentation'`)
- `sessionId`: `string` (optional; generated UUID if omitted)
- `includeHeaders`: `boolean` (default `false`)
- `includeBodies`: `boolean` (default `false`)
- `maxEvents`: integer `1..500` (default `200`)
- `maxBodyBytes`: integer `256..16384` (default `4096`)
- `maxHeaders`: integer `1..64` (default `32`)

Response (`success: true`):
- `trace_id`: `string` (matches `sessionId`)
- `status`: `'active'`
- `mode`: `'proxy' | 'instrumentation'`
- `attribution`: `'device_proxy_unattributed' | 'app_scoped_proxy' | 'app_instrumentation'`
- `device`: `{ platform, id }`
- `proxy`: `{ host: '127.0.0.1', port: number, env_var: 'MCP_HTTP_PROXY' } | null`
- `ca`: `{ cert_path: string, spki_sha256_base64: string, valid_until_iso: string, key_destroyed_on_stop: true } | null`
- `setup_guidance`: `{ summary: string, required_steps: string[], snippets: Record<string, string> }` (always concise; expanded on failure)
- `limitations`: `string[]` (e.g., unobserved `Proxy.NO_PROXY`, Android `127.*` bypass, pinning fails closed)

Failure codes (returned cleanly with `success: false`, `failure_code`, `error`, and actionable `setup_guidance`):
- `INVALID_ARGUMENT`: invalid bounds/enum or `mode: 'instrumentation'` without `appId`
- `UNSUPPORTED_PLATFORM`: `mode: 'proxy'` on physical iOS device (no `simctl keychain` or `adb reverse` equivalent)
- `DEVICE_PROXY_CONFLICT`: another active proxy trace already owns `(platform, deviceId)`
- `DUPLICATE_SESSION`: `sessionId` already active
- `USER_PROXY_ACTIVE`: Android `settings get global http_proxy` is already set to a non-empty value (`!= null`, `!= ''`, `!= ':0'`) — never overwritten
- `OPENSSL_UNAVAILABLE`: `openssl` binary not found for CA generation
- `MANUAL_CA_TRUST_REQUIRED` / `PROXY_NOT_CONFIGURED` / `PINNING_DETECTED`: structured diagnostic guidance surfaced when handshake failures or unproxied runs are detected

### `get_http_trace`

Input schema:
- `sessionId`: `string` (required; accepts `trace_id` from `start_http_trace`)
- `limit`: integer `1..500` (optional; returns newest matching events up to `limit`)
- `urlContains`: `string` (optional case-insensitive substring filter applied after redaction)
- `method`: `string` (optional uppercase HTTP method filter)
- `statusClass`: `'2xx' | '3xx' | '4xx' | '5xx' | 'error'` (optional)
- `actionRef`: optional `{ sessionId, actionId }` (standard `correlated-evidence.md` correlation; never claims causality)

Response:
- `success`: `boolean`
- `trace_id`, `status`: `'active' | 'stopped' | 'not_found'`, `mode`, `attribution`, `device`
- `event_count`, `dropped_events`, `max_events`, `truncated`
- `tls_handshake_failures`: `number` (when `> 0` in `proxy` mode, includes concise `diagnostic_hint` pointing at `MANUAL_CA_TRUST_REQUIRED` / `PINNING_DETECTED`)
- `events`: `CapturedHttpEvent[]` (URL, method, statusCode, status, networkError, errorDetail, startedAtMs, completedAtMs, durationMs, requestHeaders, responseHeaders, headersTruncated, requestBody, responseBody, appId, pid, actionAssociation)

### `stop_http_trace`

Input schema:
- `sessionId`: `string` (required)

Behavior & response:
- Closes proxy sockets / stops owned log stream, restores Android `http_proxy` to `:0`, removes only the owned `adb reverse` port, overwrites & deletes ephemeral CA private key directory, retains the redacted snapshot for optional final `get_http_trace` read (bounded), and reports `{ success, trace_id, status: 'stopped', event_count, dropped_events, tls_handshake_failures, cleanup: { proxy_restored, reverse_removed, ca_destroyed, stream_stopped, warnings } }`.
- Calling `stop_http_trace` on an already-stopped session is idempotent (`success: true`, `status: 'stopped'`).

## 3. Platform behaviour, security, and privacy

- **Pre-persistence redaction**: Reuse the proven redaction rules from Assessment 043 (`redactUrl`, `redactHeaders`, `sanitizeBody`, `redactInlineSecrets`) so raw tokens, cookies, credentials, JWTs, Bearer values, and sensitive JSON keys are replaced with `[REDACTED]` *before* storing in memory or returning to MCP clients.
- **Bounded defaults**: `includeHeaders: false`, `includeBodies: false`, 4,096 UTF-8 byte body preview (`truncated: true`), binary elision (`omittedReason: 'binary_content_type'`), 200-event ring buffer per session.
- **Android `proxy` mode**: Uses `adb reverse tcp:<port> tcp:<port>` + `settings put global http_proxy 127.0.0.1:<port>`. Aborts with `USER_PROXY_ACTIVE` if a user proxy exists; restores `:0` and removes only its own reverse port in `finally` / `stop_http_trace` / `shutdown()`.
- **iOS Simulator `proxy` mode**: Runs `xcrun simctl keychain <udid> add-root-cert <caPath>` with a 15-minute ephemeral CA and destroys its private key on stop/exit. **Never** calls `simctl keychain reset` or macOS `networksetup`. Returns `env_var: 'MCP_HTTP_PROXY'` and the `#if DEBUG` `connectionProxyDictionary` snippet.
- **`instrumentation` mode**: Spawns an owned app-scoped log reader (`adb logcat -T 1 --pid=<pid>` / `simctl spawn <udid> log stream --predicate`) parsing `MCP_HTTP_INSTRUMENTATION <json>` lines directly into the same redacted capture session, with exact `pid` and `appId` attribution (supports certificate-pinned apps and physical Android devices).
- **Non-causal action association**: When `actionRef` is passed or an active evidence context exists, sets `event_time_comparable: false` and `causality_note: 'Temporal association does not prove causal ownership.'`.

## 4. Module layout (respecting `docs/code-structure.md`)

- `src/contracts/http-trace.ts` — shared types, option validation, constants (`INVALID_ARGUMENT`)
- `src/observe/network/http-trace/redact.ts` — URL, header, inline-secret, and bounded body redaction
- `src/observe/network/http-trace/session.ts` — `HttpTraceSession`, ring buffer, filtering, non-causal `actionRef` association
- `src/observe/network/http-trace/ca.ts` — 15-minute ephemeral OpenSSL CA & leaf cert minting + secure destroy
- `src/observe/network/http-trace/proxy.ts` — zero-dependency Node `node:http`/`node:tls` `CONNECT` MITM proxy (with TCP + `duplexPair()` support)
- `src/observe/network/http-trace/setup.ts` — structured `setup_guidance` snippets and failure-code helpers
- `src/observe/network/http-trace/manager.ts` — `HttpTraceManager` (`start`, `get`, `stop`, `shutdown`), device isolation, Android `adb reverse`/`http_proxy`, iOS `simctl keychain`, and `instrumentation` log-stream ingestion
- `src/server/definitions/observe.ts`, `src/server/handlers/observe.ts`, `src/server/handlers/tool-handlers.ts`, `src/server.ts`, `test/fixtures/contracts/tool-definitions.json`
- Docs: `docs/tools/observe.md`, `docs/tools/TOOLS.md`, `agent-plugin/skills/mobile-debug-mcp/SKILL.md`, `docs/CHANGELOG.md`

## 5. Acceptance criteria

1. **Tool registration & parity**: `start_http_trace`, `get_http_trace`, and `stop_http_trace` are registered, validated, serialized, and reflected in `test/fixtures/contracts/tool-definitions.json`.
2. **Pre-persistence redaction & bounds**: Unit tests verify zero raw secrets in stored snapshots, default omission of headers/bodies, opt-in truncation/binary elision, ring-buffer eviction, filtering, and non-causal `actionRef` metadata.
3. **Isolation & conflict guards**: Concurrent proxy sessions on the same `(platform, deviceId)` fail with `DEVICE_PROXY_CONFLICT`; Android `USER_PROXY_ACTIVE` refuses to overwrite existing proxy settings; physical iOS returns `UNSUPPORTED_PLATFORM`; `instrumentation` requires `appId`.
4. **Live Android & iOS Simulator verification**: End-to-end MCP stdio test calls `start_http_trace` → runs fixture HTTPS `POST /api/v1/orders` → `get_http_trace` returns `201` with redacted URL/headers/bodies & realistic `durationMs` → `stop_http_trace` verifies cleanup (`proxy_restored`, `reverse_removed`, `ca_destroyed`, `scutil --proxy` untouched) for both `proxy` and `instrumentation` modes.
5. **Docs & plugin sync**: `docs/tools/observe.md`, `docs/tools/TOOLS.md`, `agent-plugin/skills/mobile-debug-mcp/SKILL.md`, and `docs/CHANGELOG.md` are updated and `npm run verify` passes cleanly (`eslint`, `check:quality`, `check:architecture`, `tsc`, `test:unit`, `check:agent-plugin`).
