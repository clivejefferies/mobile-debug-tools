# Intent: HTTP Trace Ergonomics, Redaction Precision & iOS Proxy Auto-Wiring

- **Originator:** User (from end-to-end testing of `mobile-debug-mcp@0.40.1` against `com.ideamechanics.modul8.dev`)
- **Date:** 2026-12-19
- **Status:** Approved by user on 2026-12-19 ("lets address them, main is ready" — scoped to items #3, #1, #4, #5)

## Problem

End-to-end testing on a real app surfaced four practical friction points in `start_http_trace` / `get_http_trace`:

1. **Redaction false positives and header misses (#3):** JSON payloads containing domain objects named `"session"` (e.g. `data.session`, `result.session`) had their entire subtrees replaced with `"[REDACTED]"`, while custom token headers like `firebase-instance-id-token` passed through unredacted.
2. **Android stale connection pools (#1):** Starting a trace while the target app was already running caused OkHttp to ignore the new global `http_proxy`, silently returning `0` events in `get_http_trace`.
3. **Waiting, noise, and context bloat (#4):** Slow API calls (~9s) required manual polling loops, background SDK traffic (Firebase/Crashlytics/RevenueCat) crowded the ring buffer, and inspecting bodies across many events bloated context.
4. **Manual iOS Simulator launch env (#5):** `start_app` / `restart_app` did not inject `SIMCTL_CHILD_MCP_HTTP_PROXY` when an iOS Simulator proxy trace was active, forcing callers to shell out to `xcrun simctl launch`.

## Desired Outcome

- Fix JSON and header redaction so domain objects like `session` stay readable while token-like keys and `token`/`secret`/`key`/`auth`/`cookie` headers are reliably redacted.
- Support optional `restartApp: true` on `start_http_trace`, warn when an already-running Android app is traced without restart, and emit a `NO_EVENTS_CHECK_APP_RESTART` hint when Android proxy `get_http_trace` returns `0` events.
- Add bounded `waitForMs`, host filtering (`includeHosts` / `excludeHosts`), `summaryOnly`, and `eventId` lookup to HTTP tracing.
- Automatically inject `SIMCTL_CHILD_MCP_HTTP_PROXY` in iOS Simulator `start_app` and `restart_app` when an active proxy trace owns that simulator.

## Constraints & Exclusions

- No new top-level MCP tools; all changes are backwards-compatible additions to existing tools.
- Android CA installation helpers (feedback item #2) are excluded from this spec and remain a separate future option.
