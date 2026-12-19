# Observation

[Documentation](../README.md) · [Tool reference](TOOLS.md)

Use observations to understand the current UI and investigate unexpected behaviour.
Screenshots show layout; UI trees expose labels, identifiers, and control state.
Logs and debug snapshots provide context when the UI does not explain a failure.
Use [interaction assertions](interact.md#expect_element_visible) to establish an
expected outcome.

## On this page

- Inspect the UI: [screenshot](#capture_screenshot), [UI tree](#get_ui_tree), [current screen](#get_current_screen), [fingerprint](#get_screen_fingerprint).
- Investigate a failure: [logs](#get_logs), [debug snapshot](#capture_debug_snapshot), [log streams](#start_log_stream--read_log_stream--stop_log_stream), [HTTP traces](#start_http_trace--get_http_trace--stop_http_trace).
- Check whether the UI has settled: [app readiness](#app-readiness).

To connect an observation to a specific action, use [evidence
correlation](correlated-evidence.md). For performance questions, collect a
[system trace](system-traces.md) around the interaction. For log-inferred network
checks and HTTPS capture boundaries, see [network activity](interact.md#classify_action_outcome--get_network_activity)
and the [HTTP inspection feasibility assessment](../specs/043-http-inspection-feasibility/report.md).

## get_logs

Fetch recent logs as structured entries for diagnosis.

Use logs as a debugging aid only. Prefer `expect_*` for verification, and use logs after verification fails or when an error is suspected.

Input (example):

```json
{ "platform": "android", "appId": "com.example.app", "deviceId": "emulator-5554", "pid": 1234, "tag": "MyTag", "level": "ERROR", "contains": "timeout", "since_seconds": 60, "limit": 50 }
```

Defaults:

- No filters → return the most recent 50 log entries (app-scoped if appId provided), across all levels.

When to use get_logs:

- After deterministic verification fails.
- When you suspect a crash, error, or silent failure that the UI doesn't expose.
- To provide additional debugging context correlated with an action.

Do NOT use get_logs as the primary signal for success/failure, or call it repeatedly without new actions.

Response (structured):

```json
{ "device": { "platform": "android", "id": "emulator-5554" }, "logs": [ { "timestamp": "2026-03-30T16:00:00.000Z", "level": "ERROR", "tag": "MyTag", "pid": 1234, "message": "Something failed" } ], "logCount": 1, "source": "pid|package|process|broad", "meta": { "filters": { "tag": "MyTag", "level": "ERROR" }, "pidArg": 1234 } }
```

Notes:

- Each log entry: timestamp (ISO), level (VERBOSE|DEBUG|INFO|WARN|ERROR), tag (string), pid (number|null), message (string).
- Logs ordered oldest → newest. logCount equals number of entries returned.
- `source`: indicates how logs were filtered at collection time. Values: `pid` (filtered by process id), `package` / `process` (filtered by app/package/bundle), or `broad` (unfiltered system logs).
- `meta`: debugging information about filters and collection method (e.g., pid detection, effective limit).
- Supported filters: pid, tag, level, contains, since_seconds, limit.
- Opt-in diagnostic mode: pass `diagnosticMode: true` (plus optional `includeCategories` and `maxDiagnosticEntries`, `1..200`) to return `result.diagnostic` with deterministic categories (`crash`, `app_error`, `system_error`, `timeout`, `background_noise`, `unknown`), `noise_summary`, `time_bounds`, `truncation`, `provenance`, `evidence_correlation` (with `event_time_comparable: false` and explicit non-causality note), and redacted bounded excerpts (`<= 512` chars) while omitting `crashLines` and the duplicate raw `{ logs }` block. Omitting `includeCategories` excludes `background_noise` entries from `signals` while still summarizing them in `noise_summary`; pass `background_noise` in `includeCategories` to include them in `signals`.
- Platform behaviour: Android uses `adb logcat` with source-side filters where possible; iOS uses unified logging (`log show`/simctl) and maps subsystem/category → tag.
- Errors are returned as structured objects with `error.code` and `error.message`. Possible codes: LOGS_UNAVAILABLE, INVALID_FILTER, PLATFORM_NOT_SUPPORTED, INTERNAL_ERROR.

## capture_screenshot
Capture the current screen. Returns JSON metadata followed by one or more image blocks.

Input:

```
{ "platform": "android", "deviceId": "emulator-5554" }
```

Response (metadata):

```json
{ "device": { "platform": "android", "id": "emulator-5554" }, "result": { "resolution": { "width": 1080, "height": 2400 }, "mimeType": "image/webp" } }
```

Notes:
- The image block may use WebP, PNG, or a compatibility fallback such as JPEG.
- Best used for inspection and debugging, not as a primary verification mechanism.

---

## get_ui_tree
Return the parsed UI hierarchy for the current screen.

Input:

```
{ "platform": "android", "deviceId": "emulator-5554" }
```

Response (selected fields):

```json
{ "device": { "platform": "android", "id": "emulator-5554" }, "screen": "", "resolution": { "width": 1080, "height": 2400 }, "snapshot_session_id": "example-server-session", "snapshot_revision": 12, "captured_at_ms": 1710000000123, "loading_state": { "active": true, "signal": "spinner", "source": "ui_tree" }, "elements": [ { "text": "Sign in", "type": "android.widget.Button", "resourceId": "com.example:id/signin", "clickable": true, "bounds": [0,0,100,50], "state": { "enabled": true }, "stable_id": "com.example:id/signin", "role": "button", "test_tag": "com.example:id/signin", "selector": { "value": "com.example:id/signin", "confidence": { "score": 1, "reason": "resource_id" } }, "semantic": { "is_clickable": true, "is_container": false } } ] }
```

Notes:
- Useful for inspection, selector development, and fallback debugging.
- Elements may include a normalized `state` object when the platform exposes readable state such as checked, selected, focused, expanded, text input, or slider values.
- Elements may also include platform-native identity hints such as `stable_id`, `role`, `test_tag`, `selector`, and `semantic`.
- The tree response may include `snapshot_revision`, `captured_at_ms`, and `loading_state` when a reliable signal is available.
- Successful tree observations include `snapshot_session_id`, a random identifier
  for this server process. Use it with `snapshot_revision` for
  [conditional actions](interact.md#conditional-actions) on the same device.
  Compact tree responses preserve the session ID and revision. Never derive an
  expectation from an error tree, even when it carries an older revision.
- Prefer `wait_for_ui` for deterministic element resolution in interactive flows.
- Android reads the accessibility hierarchy with `uiautomator dump` through ADB. No helper APK is installed or required.

---

## get_current_screen
Get visible Android activity.

Input:

```
{ "deviceId": "emulator-5554" }
```

Response:

```json
{ "device": { "platform": "android", "id": "emulator-5554" }, "package": "com.example.app", "activity": "com.example.app.MainActivity", "shortActivity": "MainActivity" }
```

---

## capture_debug_snapshot
Capture a complete debug snapshot of the app state for diagnostics and post-mortem analysis.

Input:

```json
{
  "reason": "optional string describing why snapshot is taken",
  "includeLogs": true,
  "includeScreenshot": true,
  "logLines": 200,
  "platform": "android",
  "appId": "optional package/bundle id to scope logs",
  "deviceId": "optional device serial/udid",
  "sessionId": "optional log stream session id to prefer"
}
```

Behavior:
- Captures screenshot (base64), current activity (Android), screen fingerprint, full UI tree, and recent logs.
- On Android, the fingerprint uses the fresh tree returned in the same snapshot.
  A failed tree acquisition makes both components unavailable.
- Prefers active log stream entries (read_log_stream) and falls back to get_logs when no active stream is available.
- Returns partial data when components fail and includes per-part error fields (e.g. `screenshot_error`, `ui_tree_error`).
- Caps logs to `logLines` entries and prefers recent entries.
- Fast by default: does not wait for new logs and avoids long blocking operations.
- Returns a dual-layer payload:
  - `raw` is authoritative and contains the underlying observation data unchanged.
- `semantic` is optional, derived from `raw`, and intended for planning only.
- `raw` now includes `snapshot_revision`, `captured_at_ms`, and `loading_state` when detectable.

Response (selected fields):

```json
{
  "raw": {
    "timestamp": 1710000000000,
    "reason": "Crash after tapping checkout",
    "activity": "CheckoutActivity",
    "fingerprint": "abc123",
    "screenshot": "<base64 PNG string>",
    "ui_tree": { "elements": [] },
    "logs": [ { "timestamp": "2024-03-09T12:00:00.000Z", "level": "ERROR", "tag": "CheckoutViewModel", "pid": 1234, "message": "NullPointerException at CheckoutViewModel" } ]
  },
  "semantic": {
    "screen": "Checkout",
    "signals": {
      "has_error_logs": true,
      "has_clickable_elements": false
    },
    "actions_available": ["review checkout", "inspect error"],
    "confidence": 0.82,
    "warnings": []
  }
}
```

Notes:
- Useful immediately after detecting crashes or unexpected UI behaviour.
- Do not expect perfect data during a crash; tool is designed to return best-effort context and include errors for failed parts.
- Treat `semantic` as planning guidance only; `raw` remains the source of truth.

---

## get_screen_fingerprint
Generate a stable fingerprint representing the visible screen. Useful for detecting navigation changes, preventing loops, and synchronization.

Input (optional):

```
{ "platform": "android", "deviceId": "emulator-5554" }
```

Response:

```json
{ "fingerprint": "<sha256_hex>", "activity": "com.example.app.MainActivity" }
```

Notes:
- Uses get_ui_tree and (on Android) get_current_screen as inputs.
- Normalises visible, interactable or structurally significant elements (class/type, resourceId, text, contentDesc).
- Trims and lowercases text, filters out likely dynamic values (timestamps, counters).
- Sorts deterministically (top-to-bottom, left-to-right) and limits elements to 50.
- Returns fingerprint: null and an error message if the UI tree or activity cannot be retrieved.

Guidance:
- Use as a baseline for `wait_for_screen_change`.
- Use fingerprints to define expected screens for `expect_screen`.

---

## start_log_stream / read_log_stream / stop_log_stream
Start an app-scoped background stream on Android (`adb logcat`) or an iOS
simulator (`xcrun simctl ... log stream`). Start with `start_log_stream`:

```json
{
  "platform": "android",
  "deviceId": "emulator-5554",
  "packageName": "com.example.app",
  "sessionId": "app-diagnostics",
  "level": "error"
}
```

`packageName` is required and is also used for an iOS bundle ID. `platform`
defaults to Android. Android accepts `level`: `error` (default), `warn`, `info`,
or `debug`. The iOS adapter does not use that level argument. Omitted session IDs
use `default`; supply an explicit ID to keep diagnostic streams distinct.

Pass the same session ID to `read_log_stream` and, when finished,
`stop_log_stream`:

```json
{ "sessionId": "app-diagnostics" }
```

Use distinct session IDs across platforms: when an ID exists only on iOS, read
and stop select iOS; otherwise they select Android. Reads retain the stream's device scope.
`read_log_stream` also accepts the optional [action reference](correlated-evidence.md)
for evidence correlation. Each stream starts with a fresh file in a private server directory. Server
shutdown terminates active stream subprocesses and removes their owned files. A read returns accumulated entries, `stream_status`
(`active`, `stopped`, `exited`, `untracked`, or `not_found`), `device` when
tracked, and any available crash summary; reading does not itself stop the
background stream. `stop_log_stream` returns `{ success: true, stopped, stream_status }`.

Example read response (selected fields):

```json
{ "device": { "platform": "android", "id": "emulator-5554" }, "stream_status": "active", "entries": [ { "timestamp": "2026-03-20T12:00:00Z", "level": "ERROR", "tag": "AppTag", "pid": 1234, "message": "FATAL EXCEPTION" } ], "crash_summary": { "crash_detected": true } }
```

## App readiness

`get_app_readiness` observes at most two fresh hierarchies; `wait_for_app_ready`
waits for settled evidence within one budget. Require `platform`; optionally
select `deviceId`. Each call pins its device and keeps its sampling history local.

| Control | Default | Accepted integer range |
| --- | --- | --- |
| `timeoutMs` | get: 15000; wait: 30000 | 100–60000 |
| `stabilityMs` | 500 | 100–10000 |
| `pollIntervalMs` (wait only) | 500 | 100–1000 |

```json
{ "platform": "android", "deviceId": "emulator-5554", "timeoutMs": 30000 }
```

Both return `success`, resolved `device`, `readiness`, `elapsed_ms`, and a
`failure_code` on failure. Get succeeds when it establishes loading, transitioning,
or settled; wait succeeds only for settled. Codes are `READINESS_UNAVAILABLE`,
`READINESS_TIMEOUT`, and `DEVICE_UNAVAILABLE`. Invalid/unknown inputs are rejected.

`readiness.state` is loading, transitioning, settled, unknown, or debugger_paused
for an owned Android debugger stop. Visible native
progress indicators establish loading; exact Loading / Please wait labels
(ignoring case, whitespace and trailing dots/ellipsis) are heuristic loading.
Loading takes priority over unchanged trees. Two different valid signatures show
transitioning; consecutive identical signatures spanning the stability window
show settled. Failed, empty, stale-session, wrong-device, or invalid observations
cannot establish stability and break sample continuity. Broad legacy loading
keywords such as a button named Progress are not sufficient loading evidence.

The summary includes `basis` (observed/heuristic/insufficient), `scope: device_ui`,
latest successful capture time and snapshot session/revision, sample
count, `stable_for_ms`, up to eight signal-code evidence records, limitations,
and capability flags. Evidence excludes UI text and full trees. Managed Android
[debugger pauses](debugger.md) are reported from session evidence without acquiring
a UI tree; readiness waits fail with `DEBUGGER_PAUSED`. Supported managed iOS
simulator debugger sessions also report pauses. External-debugger pause
detection remains unsupported. Unresponsive detection is unsupported; neither
slow hierarchy retrieval nor a deadline expiry proves a pause or unresponsiveness.

Tree responses (including compact and nested trees) add a single-sample readiness
summary without extra reads. It reports an owned debugger pause when known;
otherwise a single-sample summary reports loading or unknown; it does
not inherit stability from an earlier request. Existing loading/delta fields and
compact error evidence are preserved.

Readiness describes normalized foreground UI during the capture window. It does
not verify foreground app identity, process health, business outcome, or backend
completion, and does not guarantee the UI will stay unchanged. A screenshot alone
never establishes readiness. Network observation windows and device input are
untouched. Timeouts include `DEADLINE_EXCEEDED` and retain the last valid
readiness evidence; an aborted acquisition does not erase that observation.
A non-timeout observation failure still makes current state unknown. Sampling and subprocess cleanup respect outer budgets.
Transport cancellation does not currently abort platform reads immediately;
reads remain bounded by their operation deadlines.

See [readiness-aware waits](interact.md#readiness-aware-waits) to combine this
signal with a specific UI predicate.

### Device readiness evidence

`get_app_readiness`, `wait_for_app_ready`, readiness-enabled UI waits and shared
interaction action results include a separate `device_readiness` object:

- `wakefulness`: awake, asleep, transitioning, unknown or unsupported.
- `lock_state`: locked, unlocked, unknown or unsupported.
- `blockers`: DEVICE_ASLEEP, DEVICE_LOCKED, DEVICE_TRANSITIONING or DEBUGGER_PAUSED.
- `input_ready`: false for an observed blocker; otherwise null (not established).
- `evidence`: bounded signal codes, sources and host epoch `captured_at_ms` values.
- `limitations`: explicit unavailable/unverified signal codes.

Android reads explicitly targeted power/keyguard flags; missing or contradictory
flags yield unknown. Known device blockers prevent readiness-wait success even
when a lock-screen tree is stable. Waits allow natural recovery within the same
budget; expiry retains READINESS_TIMEOUT and the last device observation.
Within one wait, an inconclusive device probe retains any last-known blocker
for that axis, including its original evidence timestamp and the new probe-failure
limitation. `DEVICE_BLOCKER_EVIDENCE_RETAINED` distinguishes that historical
evidence; only a fresh conclusive state clears the corresponding blocker.
Unknown/unsupported signals without an earlier blocker retain existing
UI-stability semantics and cannot prove input readiness. Managed debugger pause
keeps its existing guard priority.

On iOS, the CoreDevice lock query reports unsupported only for an explicit
matching capability rejection; other failures yield unknown. Successful lock
response semantics remain unverified. The tested iOS 26.4 simulator rejected
lock-state queries, and wakefulness remains unknown: display/backlight output
was not a reliable sleep signal. Physical iOS support was not established.

No probe wakes, unlocks or changes security settings. Probe timeouts are at most
1,000 ms each, clipped to the existing operation budget, with no retries or
cross-call cache. Device evidence describes capture time, not an atomic promise
about later input. Known blockers are checked before readiness UI acquisition.
Tree-only observations retain their existing single-sample UI summary and do
not perform these additional device probes.

---

## start_http_trace / get_http_trace / stop_http_trace

Capture session-scoped, redacted HTTP/HTTPS traffic on Android or iOS Simulator.
Unlike `get_network_activity` (which only scrapes plain-text OS logs), these tools
provide real request/response status codes, timings, and optional bounded headers/bodies.

- **`start_http_trace`**:
  - `platform`: `"android"` | `"ios"` (required)
  - `mode`: `"proxy"` (default) | `"instrumentation"`
  - `caMode`: `"persistent"` | `"ephemeral"` (proxy mode only; defaults to `"persistent"` on Android for one-time debug CA setup and `"ephemeral"` on iOS Simulator)
  - `rotateCa`: optional boolean (default `false`); when `true` with `mode: "proxy"` and `caMode: "persistent"`, shreds and regenerates the persistent local dev CA before starting
  - `restartApp`: optional boolean (default `false`); when `true` (requires `appId`), immediately restarts `appId` after starting the trace so existing HTTP connection pools pick up the proxy
  - `deviceId`: optional explicit serial / UDID
  - `appId`: required when `mode` is `"instrumentation"` or `restartApp` is `true`
  - `sessionId`: optional explicit session ID (defaults to generated UUID)
  - `includeHeaders` / `includeBodies`: optional booleans (default `false`)
  - `includeHosts` / `excludeHosts`: optional hostname allowlist/blocklist (exact or subdomain suffix match, up to 50 entries) applied before ring-buffer storage
  - `maxEvents` (`1..500`, default `200`), `maxBodyBytes` (`256..16384`, default `4096`), `maxHeaders` (`1..64`, default `32`)
- **`get_http_trace`**: `sessionId` (required), optional `limit`, `urlContains`, `method`, `statusClass` (`2xx` | `3xx` | `4xx` | `5xx` | `error`), `includeHosts`, `excludeHosts`, `waitForMs` (`0..30000` bounded wait for a matching event on an active trace), `eventId` (single-event detail fetch), `summaryOnly` (lightweight summaries without headers/bodies), and `actionRef`.
- **`stop_http_trace`**: `sessionId` (required, idempotent). Closes sockets, restores Android `http_proxy` to `:0`, removes only its owned `adb reverse` port, stops instrumentation log streams, removes per-session leaf cert temp directories, and shreds ephemeral CA private keys (persistent local dev CAs remain on disk with `cleanup.ca_destroyed: false` and no warning).

### Safety and platform boundaries
- Server-side redaction replaces sensitive scalar keys (tokens, API keys, secrets, passwords, cookies, `sessionId`/`sessionToken`), any header containing `token`/`secret`/`key`/`auth`/`cookie`, Bearer values, JWTs, URL query/fragment secrets, and truncated JSON secret prefixes with `[REDACTED]` before storage while recursing into nested domain objects (such as `data.session`); still inspect and protect captured trace output rather than assuming every custom secret format is caught.
- In `mode: "instrumentation"`, Android debug builds must log at `INFO` level under tag `MCPHttp` (`Log.i("MCPHttp", "MCP_HTTP_INSTRUMENTATION " + json)`) with matching `appId`; iOS Simulator debug builds must include `appId` in the subsystem or message. Because instrumentation writes to OS logs before the server reads them, **omit or redact sensitive fields in app code before logging**.
- Pre-existing Android `http_proxy` values are never overwritten (`USER_PROXY_ACTIVE`), and `adb reverse --no-rebind` prevents overwriting existing reverse mappings. If the target Android app was already running before `start_http_trace`, restart it (`restart_app`) so existing HTTP connection pools pick up the proxy.
- If `stop_http_trace` reports `cleanup.warnings` (for example after an ADB disconnect), inspect the individual warnings and `cleanup.proxy_restored`: reconnect the device and call `stop_http_trace` again (incomplete cleanup is retained for retry and shutdown). Only manually run `adb shell settings put global http_proxy :0` if a `proxy`-mode trace owned the device proxy and `cleanup.proxy_restored` is `false` (do not reset the proxy for instrumentation stream warnings).
- macOS system-wide proxy (`networksetup`) is never modified and `simctl keychain reset` is never run automatically. On iOS Simulator, `start_app` and `restart_app` automatically inject `SIMCTL_CHILD_MCP_HTTP_PROXY=127.0.0.1:<port>` while a proxy trace is active on that simulator. iOS Simulator defaults to a 15-minute ephemeral CA; Android defaults to a reusable 90-day local dev CA in `~/.mobile-debug-mcp/dev-ca/` (`0700` dir, `0600` private key; leaf certs remain <= 15 minutes; override path with `MOBILE_DEBUG_MCP_CA_DIR`, rotate with `rotateCa: true` — re-copy `@raw/mcp_debug_ca` and rebuild, or reinstall the user CA, after rotation or automatic root replacement).
- Certificate-pinned and release (`debuggable=false`) builds fail closed under `proxy` mode; use `mode: "instrumentation"` for pinned apps and physical Android devices.
- Physical iOS devices return `UNSUPPORTED_PLATFORM` for both `proxy` and `instrumentation` modes.
