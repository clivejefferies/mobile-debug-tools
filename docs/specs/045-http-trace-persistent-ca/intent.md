# Intent: Reusable Local Dev CA for Android HTTP Proxy Tracing

- **Originator:** User (via real-world agent testing of `mobile-debug-mcp@0.40.0` against `com.ideamechanics.modul8.dev` on Android 17 `emulator-5554`)
- **Date:** 2026-12-19
- **Status:** Approved by user on 2026-12-19 ("yes" — approved intent, Android default `caMode: "persistent"` / iOS default `"ephemeral"`, and `rotateCa: true` on `start_http_trace` with no new MCP tool)

## Problem

In `mobile-debug-mcp@0.40.0`, `start_http_trace` (`mode: "proxy"`) mints a new 15-minute ephemeral root CA for every trace session and destroys it on `stop_http_trace`. On Android `user` builds without `adb root`, trusting a proxy CA requires either bundling the public certificate in `src/debug/res/raw/mcp_debug_ca.pem` via `<debug-overrides>` or installing it in Android Settings. Because the CA changes every session, Android proxy tracing cannot achieve one-time setup — real-world tests fail closed at TLS handshake (`MANUAL_CA_TRUST_REQUIRED_OR_PINNING`) unless the app is rebuilt or the cert is reinstalled for every trace.

Additionally, real-world testing showed that Android apps already running when `start_http_trace` configures `http_proxy` keep using existing connection pools until restarted, which is not yet called out in `setup_guidance` or the usage skill.

## Desired Outcome

- Enable **one-time Android debug CA setup** using a reusable developer-local root CA stored on the host (e.g. `~/.mobile-debug-mcp/dev-ca/`), so copying the public `.pem` into `src/debug/res/raw/mcp_debug_ca.pem` (or installing it once in emulator Settings) works across all subsequent `start_http_trace` sessions without rebuilding or manual clicks.
- Preserve short-lived ephemeral CAs on iOS Simulator (where `simctl keychain add-root-cert` is automatic).
- Provide a clean way to rotate/regenerate the persistent local CA on demand.
- Document and surface in `setup_guidance` and `SKILL.md` that already-running Android apps should be restarted after `start_http_trace` so HTTP clients pick up the proxy.

## Affected Clients & Platforms

- **Platforms:** Android (`mode: "proxy"` primary target); iOS Simulator (preserves ephemeral default).
- **MCP clients:** All MCP clients calling `start_http_trace` / `stop_http_trace` and agents following `agent-plugin/skills/mobile-debug-mcp/SKILL.md`.

## Success Criteria

1. Starting two consecutive Android `mode: "proxy"` traces reuses the same local dev CA certificate (`ca.cert_path` and `ca.spki_sha256_base64` match across sessions) and leaves the persistent CA intact on `stop_http_trace` (`ca_destroyed: false`, `key_destroyed_on_stop: false`).
2. Ephemeral mode still mints a 15-minute CA and shreds/deletes it on `stop_http_trace` (`ca_destroyed: true`, `key_destroyed_on_stop: true`).
3. Rotating the persistent CA shreds the old private key and issues a fresh CA with a new SPKI hash.
4. `setup_guidance`, `docs/tools/observe.md`, `docs/tools/TOOLS.md`, and `SKILL.md` clearly document one-time CA setup and restarting already-running Android apps after `start_http_trace`.

## Constraints & Exclusions

- Private key stays local (`0600` permissions in a `0700` directory); only the public `.pem` is ever copied into a debug build or device.
- Release builds (`debuggable=false`) and certificate-pinned endpoints remain fail-closed.
- No new top-level MCP tool if options on `start_http_trace` suffice.
- No mutation of macOS `networksetup` or `simctl keychain reset`.

## Open Questions

1. **Default on Android:** Should `start_http_trace` (`mode: "proxy"`) default to `caMode: "persistent"` on Android (and `"ephemeral"` on iOS), or default to `"ephemeral"` on both platforms and require opt-in `caMode: "persistent"`?
2. **CA rotation UX:** Is an optional `rotateCa: true` boolean on `start_http_trace` sufficient for regenerating the persistent CA, without adding a new MCP tool?
