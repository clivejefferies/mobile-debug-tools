# Spec 046: HTTP Trace Ergonomics, Redaction Precision & iOS Proxy Auto-Wiring

- **Intent:** [intent.md](./intent.md)
- **Date:** 2026-12-19
- **Status:** Approved by user on 2026-12-19 ("ok")

## 1. JSON & Header Redaction Precision (#3)

- **Preserve scalar `session` protection (`isSensitiveKey` in `src/observe/network/http-trace/redact.ts`):**
  - Keep `'session'` alongside `'sessionid'`, `'sessiontoken'`, `'sessionkey'`, `'sessionsecret'`, `'phpsessid'`, `'jsessionid'`, `'connectsid'` so scalar values (`?session=abc`, form `session=abc`, header `session`, JSON scalar `{"session":"abc"}`) remain redacted.
- **Domain-object vs strict credential JSON redaction (`redactJsonValue`):**
  - For container-friendly keys (`session`, `auth`), recurse into non-null plain objects (keeping `data.session` and `data.auth.provider` readable while redacting inner secrets).
  - For strict credential keys (`token`, `password`, `secret`, `apikey`, `sessionToken`, etc.), redact the entire value — including arrays (`{"token":["secret"]}`, `{"password":["hunter2"]}`) and wrapper objects (`{"token":{"value":"abc"}}`).
- **Broader header redaction (`isSensitiveHeader`):**
  - Redact any HTTP header whose normalized name matches `isSensitiveKey` **or** contains any of `token`, `secret`, `key`, `auth`, or `cookie` (catching `firebase-instance-id-token`, `x-csrf-token`, `x-api-key`, etc.).

## 2. Android Stale Connection Pool Prevention (#1)

- **`start_http_trace` input:** Add optional `restartApp?: boolean` (default `false`).
  - Rejected with `INVALID_ARGUMENT` if `restartApp: true` without `appId`.
  - When `restartApp: true`, after the trace starts successfully, restarts `appId` on the resolved device and includes `app_restarted: boolean` (plus `warnings` if restart fails; the trace remains active).
- **Already-running warning:** When `platform === 'android'`, `mode === 'proxy'`, `appId` is provided, and `restartApp` is `false`, check running PIDs for `appId`; if non-empty, include a `warnings` entry noting that existing HTTP connection pools may bypass `http_proxy` until restarted.
- **Zero-event diagnostic hint (`get_http_trace`):** When `platform === 'android'`, `mode === 'proxy'`, `event_count === 0`, and `tls_handshake_failures === 0`, return:
  ```json
  {
    "diagnostic_hint": {
      "code": "NO_EVENTS_CHECK_APP_RESTART",
      "message": "No HTTP events captured yet. If the target app was already running before start_http_trace, restart it (restart_app or restartApp: true) so existing connection pools pick up http_proxy."
    }
  }
  ```

## 3. Waiting, Host Filtering & Single-Event Fetch (#4)

- **Host filters (`includeHosts?: string[]`, `excludeHosts?: string[]`):**
  - Optional arrays of up to 50 non-empty hostname strings on both `start_http_trace` (ingestion-time filter before ring buffer insertion) and `get_http_trace` (query-time filter).
  - Case-insensitive exact or subdomain suffix match (e.g. `crashlytics.com` matches `crashlytics.com` and `firebase-settings.crashlytics.com`; leading `*.` is normalized away).
  - If `includeHosts` is non-empty, only matching hosts pass; `excludeHosts` always drops matching hosts.
- **Bounded wait on `get_http_trace` (`waitForMs?: number`):**
  - Optional integer `0..30000` (default `0`).
  - When `waitForMs > 0`, session is `active`, and current query returns `0` matching events, subscribes to session record notifications (no busy-polling) and resolves as soon as a matching event arrives, the session stops, or `waitForMs` elapses.
  - Response includes `waited_ms` when `waitForMs > 0`.
- **Single-event lookup & compact summaries on `get_http_trace`:**
  - `eventId?: string`: filters to the single event with `event.id === eventId` (preserving full captured headers/bodies).
  - `summaryOnly?: boolean` (default `false` for backwards compatibility): when `true` (and `eventId` is not set), omits `requestHeaders`, `responseHeaders`, `requestBody`, and `responseBody` from returned events while preserving `requestBodyByteLength` / `responseBodyByteLength` metadata so callers can inspect one event via `eventId`.

## 4. iOS Simulator `SIMCTL_CHILD_MCP_HTTP_PROXY` Auto-Wiring (#5)

- Add `HttpTraceManager.getActiveProxyPort(platform, deviceId): number | null`.
- In `src/manage/ios.ts` (`iOSManage.startApp`, which `restartApp` also calls), resolve the target simulator UDID and check `httpTraces.getActiveProxyPort('ios', resolvedDeviceId)`.
- When active, pass `SIMCTL_CHILD_MCP_HTTP_PROXY=127.0.0.1:<port>` in the child environment of `xcrun simctl launch` (via optional `env` parameter on `execCommand` in `src/utils/ios/utils.ts`). Does not mutate `process.env` or macOS `networksetup`.

## Affected Modules & Docs

- `src/contracts/http-trace.ts` — input validation for `restartApp`, `includeHosts`, `excludeHosts`, `waitForMs`, `eventId`, `summaryOnly`
- `src/observe/network/http-trace/{redact,session,lifecycle,manager,index}.ts`
- `src/server/{definitions,handlers}/observe.ts` & `test/fixtures/contracts/tool-definitions.json`
- `src/manage/ios.ts` & `src/utils/ios/utils.ts`
- `docs/tools/observe.md`, `agent-plugin/skills/mobile-debug-mcp/SKILL.md` (+ synced copies), `docs/CHANGELOG.md`
- `test/unit/observe/http-trace-ergonomics.test.ts`

## Acceptance Criteria

1. **AC1 — Redaction:** `data.session` / `result.session` JSON objects remain readable with inner secrets redacted; `sessionId`/`session_token` scalars are redacted; `firebase-instance-id-token` and other `*token*`/`*secret*`/`*key*`/`*auth*`/`*cookie*` headers are redacted.
2. **AC2 — Android restart & hints:** `start_http_trace` with `restartApp: true` restarts `appId` (and rejects `restartApp: true` without `appId`); already-running Android `appId` without `restartApp` emits a warning; Android proxy `get_http_trace` with 0 events emits `NO_EVENTS_CHECK_APP_RESTART`.
3. **AC3 — Host filtering, `waitForMs`, `summaryOnly`, `eventId`:** `includeHosts`/`excludeHosts` filter at ingestion and query time; `waitForMs` wakes immediately when a matching event arrives and bounds timeout cleanly; `summaryOnly: true` strips headers/bodies while `eventId` returns full captured detail.
4. **AC4 — iOS Simulator auto-wiring:** `iOSManage.startApp` / `restartApp` passes `SIMCTL_CHILD_MCP_HTTP_PROXY=127.0.0.1:<port>` to `simctl launch` when an active iOS proxy trace owns that simulator UDID, without mutating `process.env`.
5. **AC5 — Verification:** `npm run verify` passes (lint, quality, architecture, build, all unit tests, agent-plugin sync check) and live Android emulator check verifies `restartApp: true` + host filtering + `waitForMs`.
