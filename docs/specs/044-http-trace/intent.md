# Intent 044 — Session-scoped HTTPS inspection (`start_http_trace` / `get_http_trace` / `stop_http_trace`)

- **Source**: Follow-on implementation from [clivejefferies/mobile-debug-tools#85](https://github.com/clivejefferies/mobile-debug-tools/issues/85) and the [043 HTTP inspection feasibility assessment](../043-http-inspection-feasibility/report.md)
- **Originator**: Repository maintainer (`clivejefferies` / Clive Jefferies) in chat on 2026-12-19 (`"most apps are api heavy"`, `"shall we just do 44"`)
- **Date**: 2026-12-19
- **Status**: Approved by maintainer reply `"yeh"` in chat on 2026-12-19 (`start_http_trace` / `get_http_trace` / `stop_http_trace`; setup snippets inside `start_http_trace` diagnostics; `#85` / `043` committed first on this branch)

## Problem

Existing `get_network_activity` (`src/observe/network/index.ts`) scrapes plain-text Android `logcat` and iOS Simulator `log show` lines. On API-heavy apps, it misses silent HTTPS requests completely, reports `durationMs: 0`, omits headers/bodies, and returns noisy OS log false positives. Specification 043 already proved that a zero-dependency Node TLS MITM proxy plus structured `MCP_HTTP_INSTRUMENTATION` log ingestion works end to end on Android (`emulator-5554`, API 37 `user`) and iOS Simulator (`iPhone 17 Pro`, iOS 26.4) without mutating macOS system-wide proxy settings or adding runtime npm dependencies.

## Desired outcome and observable success criteria

Add an opt-in, session-scoped HTTP trace capability to `mobile-debug-mcp` backed by one shared capture/redaction core:

1. **Three MCP tools** mirroring the `log_stream` lifecycle: `start_http_trace`, `get_http_trace`, and `stop_http_trace` (plus an optional `prepare_http_trace` / CA export helper if desired so agents can wire `@raw/mcp_debug_ca` into Android debug builds cleanly).
2. **Two complementary modes** sharing one event schema:
   - `proxy` — zero-dependency Node `node:http`/`node:tls` `CONNECT` MITM proxy with 15-minute ephemeral OpenSSL CA (Android `adb reverse` + `http_proxy` with `:0` restore; iOS Simulator `simctl keychain add-root-cert` + per-app `MCP_HTTP_PROXY` `connectionProxyDictionary`).
   - `instrumentation` — ingests `MCP_HTTP_INSTRUMENTATION <json>` records from Android `adb logcat --pid` / iOS Simulator logs for certificate-pinned apps and physical Android devices.
3. **Pre-persistence privacy & safety**: Secret query/header/body redaction to `[REDACTED]` before storage, headers/bodies opt-in and bounded (4 KB preview cap, binary elision, 200-event ring buffer), `(sessionId, platform, deviceId)` isolation, non-causal `ActionRef` association (`event_time_comparable: false`), and automatic cleanup on `stop_http_trace` and server shutdown.
4. **Agent onboarding & docs**: Return actionable failure diagnostics (`MANUAL_CA_TRUST_REQUIRED`, `PROXY_NOT_CONFIGURED`, `PINNING_DETECTED`) with debug-only snippets, and update `docs/tools/observe.md`, `docs/tools/TOOLS.md`, `agent-plugin/skills/mobile-debug-mcp/SKILL.md`, and `docs/CHANGELOG.md`.

## Constraints, exclusions, and open questions

- **Constraints**: Zero new runtime dependencies in `package.json`; normal MCP usage requires no proxy or CA setup; preserve existing `get_network_activity` contract; never invoke macOS `networksetup`, never wipe shared simulator keychains (`simctl keychain reset`), never overwrite a pre-existing Android `http_proxy`, and never weaken release TLS or bypass pinning.
- **Exclusions**: Physical iOS proxy automation (`UNSUPPORTED_PLATFORM`), HTTP/2/WebSocket MITM (revisit `mockttp` only if needed later), and automated root-cause diagnosis.
- **Open questions for Stage 1 approval**:
  1. **Tool names & surface**: Confirm `start_http_trace`, `get_http_trace`, and `stop_http_trace` (with `mode: 'proxy' | 'instrumentation'`). Do you also want a small `get_http_trace_setup` / CA export tool, or just return the CA path + copy-paste snippets from `start_http_trace` on setup failures?
  2. **Branch / PR handling**: Ok to commit the completed `#85` feasibility artifacts (`docs/specs/043-http-inspection-feasibility/`, fixtures, tests) as a first commit on this branch (or separate PR), then implement `044-http-trace` right after?
