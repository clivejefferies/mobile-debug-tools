# Spec 045: Reusable Local Dev CA for Android HTTP Proxy Tracing

- **Intent:** [intent.md](./intent.md)
- **Date:** 2026-12-19
- **Status:** Approved by user on 2026-12-19 ("yes")

## Overview

Extend `start_http_trace` (`mode: "proxy"`) with a `caMode` option (`"ephemeral" | "persistent"`) and an optional `rotateCa` flag so Android proxy tracing supports one-time debug CA setup (`@raw/mcp_debug_ca` or Settings user CA) across sessions, while preserving short-lived ephemeral CAs as the default on iOS Simulator. Also update Android proxy guidance and usage docs to explicitly instruct restarting already-running apps after `start_http_trace`.

## Contract Changes

### `start_http_trace` Input Schema

Add two optional properties (backwards-compatible; no new MCP tool):

| Parameter | Type | Default | Rules |
| --- | --- | --- | --- |
| `caMode` | `'ephemeral' \| 'persistent'` | `'persistent'` on `android`; `'ephemeral'` on `ios` | Applies when `mode === 'proxy'`. Rejected with `INVALID_ARGUMENT` if another value is supplied. |
| `rotateCa` | `boolean` | `false` | When `true`, shreds and regenerates the persistent local dev CA before starting the proxy. Rejected with `INVALID_ARGUMENT` if `true` when `mode !== 'proxy'` or resolved `caMode !== 'persistent'`. |

### `start_http_trace` Response (`ca` object)

When `mode === 'proxy'`:

```json
{
  "ca": {
    "mode": "persistent",
    "cert_path": "/Users/<user>/.mobile-debug-mcp/dev-ca/ca.cert.pem",
    "spki_sha256_base64": "...",
    "valid_until_iso": "...",
    "key_destroyed_on_stop": false,
    "reused": true
  }
}
```

- `ca.mode`: `'persistent' | 'ephemeral'`
- `ca.key_destroyed_on_stop`: `false` for persistent, `true` for ephemeral
- `ca.reused`: `true` if an existing valid persistent CA was loaded, `false` if a new CA was minted (ephemeral, first-time persistent, expired/corrupt auto-regeneration, or `rotateCa: true`)

### `stop_http_trace` Cleanup Report

- `cleanup.ca_destroyed`:
  - `true` for `ephemeral` CAs once the ephemeral CA directory is removed (existing behavior; failure emits a warning and retains the session for cleanup retry).
  - `false` for `persistent` CAs because the persistent root CA is intentionally preserved on disk; **no warning** is emitted for preserving it. Per-session leaf working directories are still deleted on stop, and any failure to remove the session's leaf working directory emits a warning.

## Persistent CA Storage & Lifecycle

1. **Storage location:** `path.join(os.homedir(), '.mobile-debug-mcp', 'dev-ca')`, overridable via `MOBILE_DEBUG_MCP_CA_DIR` (and injectable in unit tests so tests never touch the developer's home directory).
2. **Stored files:** Only `ca.key.pem` (`0600`) and `ca.cert.pem` (`0644`) live in the persistent directory (directory mode `0700`).
3. **Isolated per-session leaf working directory:** Each proxy session creates its own temporary working directory (`mcp-http-leaf-*` in `os.tmpdir()`) for OpenSSL `index.txt`, `serial`, `newcerts/`, and leaf CSR/cert issuance, referencing the persistent `ca.key.pem` and `ca.cert.pem` read-only. On `stop_http_trace`, leaf issuance stops and the session's temp leaf directory is deleted, avoiding OpenSSL database contention or leftover leaf files.
4. **Validity:**
   - Persistent root CA: **90 days** (`validFrom = now - 5 min`, `validUntil = now + 90 days`).
   - Ephemeral root CA: **15 minutes** (unchanged).
   - Leaf certificates (both modes): **15 minutes** (clamped to the root CA's `validUntil`).
5. **Validation & auto-regeneration:** When loading an existing persistent CA, verify both files exist, `ca.cert.pem` parses as a valid `X509Certificate` with `> 24 hours` remaining validity, and `ca.key.pem` matches the certificate's public key. If missing, expired/near-expiry, corrupted, or mismatched — or if `rotateCa: true` — best-effort overwrite `ca.key.pem` with random bytes, unlink old files, and mint a fresh root CA (`reused: false`).

## Platform Differences & Guidance

- **Android (`mode: "proxy"`):** Defaults to `caMode: "persistent"`. `setup_guidance` explains:
  1. Once per root CA: copy `ca.cert_path` to `src/debug/res/raw/mcp_debug_ca.pem` with `<debug-overrides>` in `network_security_config.xml` and rebuild (or install in Android Settings for `<certificates src="user"/>`). Repeat after `rotateCa: true` or automatic root replacement.
  2. **Restart already-running apps** (`restart_app`) after `start_http_trace` so existing HTTP connection pools pick up the new `http_proxy`.
  3. Call `get_http_trace`, then `stop_http_trace`.
- **iOS Simulator (`mode: "proxy"`):** Defaults to `caMode: "ephemeral"` because `simctl keychain add-root-cert` is automatic and `simctl keychain reset` is never run. Users may still pass `caMode: "persistent"` explicitly if desired.
- **Physical iOS devices:** Remain unsupported (`UNSUPPORTED_PLATFORM`).
- **Instrumentation mode:** Unchanged; no CA is created.

## Security & Privacy

- Private key `ca.key.pem` stays local on the host (`0700` dir, `0600` file) and is never copied to the app or device; only the public `ca.cert.pem` is shared.
- Release builds (`debuggable=false`) ignore `<debug-overrides>`, and certificate-pinned endpoints remain fail-closed.
- Rotation (`rotateCa: true`) shreds the previous key before generating a replacement.

## Affected Modules & Docs

- `src/contracts/http-trace.ts` — `HttpTraceCaMode`, input validation for `caMode` and `rotateCa`
- `src/observe/network/http-trace/ca.ts` — `createOrLoadPersistentCa`, shared leaf-issuance helper, `caMode` / `reused` / `isSessionCleanedUp()`
- `src/observe/network/http-trace/proxy.ts` — accept `caMode`, `rotateCa`, `caDir` options
- `src/observe/network/http-trace/lifecycle.ts` & `manager.ts` — wire `caMode`/`rotateCa`, response `ca` metadata, persistent-aware cleanup reporting
- `src/observe/network/http-trace/setup.ts` — persistent vs ephemeral Android guidance + restart-app instruction
- `src/server/definitions/observe.ts` & `test/fixtures/contracts/tool-definitions.json` — schema update
- `docs/tools/observe.md`, `docs/tools/TOOLS.md`, `agent-plugin/skills/mobile-debug-mcp/SKILL.md` (+ synced plugin copies), `docs/CHANGELOG.md`
- `test/unit/observe/http-trace.test.ts` — unit tests for persistent reuse, rotation, expiry/corruption recovery, validation, cleanup, and Android restart guidance

## Acceptance Criteria

1. **AC1 — Android default persistent reuse:** Two consecutive Android `mode: "proxy"` traces return `ca.mode === "persistent"`, identical `ca.cert_path` and `ca.spki_sha256_base64`, `reused: false` on first creation and `reused: true` on second, `key_destroyed_on_stop: false`, and `stop_http_trace` returns `cleanup.ca_destroyed: false` with zero warnings while deleting the per-session leaf directory.
2. **AC2 — iOS default ephemeral unchanged:** An iOS Simulator `mode: "proxy"` trace defaults to `ca.mode === "ephemeral"`, `key_destroyed_on_stop: true`, `reused: false`, and `stop_http_trace` shreds and deletes the CA (`cleanup.ca_destroyed: true`). Explicit `caMode: "ephemeral"` on Android behaves identically.
3. **AC3 — Rotation & recovery:** `rotateCa: true` on a persistent trace shreds the prior key and mints a new CA (`reused: false`, different `spki_sha256_base64`). A corrupted or expired persistent CA is automatically replaced without failing start. Passing `rotateCa: true` with `caMode: "ephemeral"` or `mode: "instrumentation"` returns `INVALID_ARGUMENT`.
4. **AC4 — Leaf cert signing & short validity:** Leaf certs issued by a persistent CA validate against `ca.cert.pem`, have <=15-minute validity, and work end-to-end through the MITM proxy.
5. **AC5 — Guidance & docs:** Android proxy `setup_guidance`, `docs/tools/observe.md`, `docs/tools/TOOLS.md`, and `agent-plugin/skills/mobile-debug-mcp/SKILL.md` document once-per-root-CA persistent setup (repeating after `rotateCa: true` or automatic root replacement) and restarting already-running Android apps after `start_http_trace`.
6. **AC6 — Verification:** `npm run verify` passes (lint, quality/architecture gates, build, unit tests, agent-plugin sync check) and live Android emulator smoke verification confirms persistent CA reuse + clean teardown.
