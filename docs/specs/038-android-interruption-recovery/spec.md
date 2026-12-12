# Spec 038 — Android interruption resource visibility, lifecycle cleanup, and recovery workflow

- **Intent**: [intent.md](intent.md)
- **Investigation**: [investigation.md](investigation.md)
- **Status**: Approved on 2026-12-06 (`"lets do it"`)
- **Stage 1 approval**: Approved on 2026-12-06 (`"Approve Intent 038 with all 4 lifecycle/reporting fixes + recovery workflow docs & skill guidance"`, isolated headless `Pixel_9_Pro` AVD verification on `emulator-5554`).

## 1. Scope and exclusions

- **In scope**:
  1. `get_system_status` Android multi-device `logcat` targeting, per-device ADB state/simulator reporting, and best-effort configured AVD discovery (`emulator -list-avds`).
  2. `list_devices` / `resolveTargetDevice` Android `adbState` (`device` vs `offline` / `unauthorized`) reporting, emulator serial inference when `getprop` is unavailable, and exclusion of non-online devices from target selection.
  3. Owned log-stream lifecycle (`start_log_stream`, `read_log_stream`, `stop_log_stream`, and `src/server.ts` `shutdown()`): truncate session temp files on start, terminate owned stream subprocesses on server shutdown, and report explicit `stream_status` on read/stop.
  4. Preserve the primary interruption/failure code (`INTERRUPTED`, `TRANSPORT_OR_RESPONSE_FAILED`, etc.) in `test/device/automated/latency/end-to-end.ts` when post-interruption fixture cleanup fails on a disappeared emulator, recording cleanup failure separately.
  5. Minimal post-interruption recovery workflow in `docs/tools/{system,manage,observe}.md`, `docs/CHANGELOG.md`, and synced `agent-plugin` skills (`SKILL.md`).
- **Out of scope**:
  - Automatic emulator/AVD creation, boot, or kill inside MCP tools.
  - Persistent cross-process MCP sessions (`elementId`, `snapshot_session_id`, `interactionDiagnostics`, `debug_session_id`, `trace_id`, `log_stream`).
  - Automatic action or journey replay when pre-interruption delivery is unknown.

## 2. Required behaviour and contracts

### 2.1 `get_system_status` Android target and AVD visibility

1. **Multi-device `logcat` probe (`src/system/android.ts`)**:
   - Identify online Android targets (`adbState === 'device'`).
   - Run the `logcat -d -t 1` probe only when at least one online Android target exists; when `adb devices -l` lists multiple entries, scope the probe with `-s <firstOnlineSerial>` via `execFileSync` (1500 ms timeout) so multi-device topologies do not fail with `more than one device/emulator`. When zero online targets exist (e.g., all rows are `offline` or `unauthorized`), `logsAvailable` is `false` without adding a spurious `"Log access failed"` issue beyond the `offline`/`unauthorized`/`No Android devices` issue.
2. **Per-device entries and configured AVD inventory (`src/system/android.ts`, `src/system/android-status.ts`)**:
   - Populate `android.devices` from actual `adb devices -l` rows via `parseAdbDeviceLine` (recognizing two-token `no permissions` states and matching `simulator` on `emulator-*` serials or `\bproduct:sdk(?:_|\b)`):
     `{ id: serial, state: adbState === 'device' ? 'connected' : adbState === 'offline' ? 'offline' : adbState === 'unauthorized' ? 'unauthorized' : 'degraded', adbState, simulator }`.
   - Probe configured AVDs best-effort (`1500 ms` timeout, non-throwing) using `EMULATOR_PATH`, `<ANDROID_SDK_ROOT|ANDROID_HOME>/emulator/emulator[.exe]`, `<dirname(dirname(resolvedAdb))>/emulator/emulator[.exe]`, or `emulator` on `PATH` with `['-list-avds']` (ignoring `INFO |` diagnostic lines).
   - Add additive `android.avds: { available: boolean, configured: string[], runningSerials: string[] | null }` on `get_system_status.android`, where `runningSerials` is `null` when `!adbAvailable` or `adb devices -l` fails (emitting `DEVICE_DISCOVERY_FAILED` rather than `DEVICE_NOT_FOUND`). Absence of the `emulator` binary sets `available: false, configured: []` without adding an `issues` failure (physical-device setups may install `platform-tools` only).
   - `android.status` is `'ready'` when `adbAvailable && envValid && logsAvailable` and at least one device has `adbState === 'device'` with zero `offline`/`unauthorized`/`no permissions` issues (preserving existing `system_status.test.ts` expectations).

### 2.2 `list_devices` and `resolveTargetDevice` online vs offline Android targets

1. **`DeviceInfo` state and simulator inference (`src/types.ts`, `src/utils/android/utils.ts`)**:
   - Add optional `state?: string` to `DeviceInfo`.
   - In `listAndroidDevices(appId?, targetDeviceId?)`, parse `(serial, adbState, simulator)` via `parseAdbDeviceLine` (`isEmulator = /^emulator-\d+$/.test(serial) || /\bproduct:sdk(?:_|\b)/i.test(line)`, preserving two-token `no permissions` states).
   - When `adbState !== 'device'`, skip `getprop` and `pm path` subprocesses (preventing hangs/timeouts on `offline` targets) and return `{ platform: 'android', id: serial, state: adbState, osVersion: '', model: '', simulator: isEmulator, ...(appId ? installationFields(await probeInstallation(..., false)) : {}) }`. Online (`adbState === 'device'`) entries set `state: 'device'`.
2. **Target resolution (`src/utils/resolve-device.ts`, `src/observe/readiness.ts`)**:
   - When explicit `deviceId` matches a non-online Android entry (`found.state && found.state !== 'device'`), throw `Error("Device '<deviceId>' is <state> for platform android")`.
   - When `deviceId` is omitted in `selectDevice`, exclude non-online Android entries (`d.state && d.state !== 'device'`). If zero online candidates remain and non-online entries existed, throw `Error("No online Android devices available (<id>: <state>, ...)")` instead of selecting an `offline`/`unauthorized`/`no permissions` device.
   - Extend `isDeviceUnavailable` (`src/observe/readiness.ts`) to match `is offline|is unauthorized|is no permissions|No online .* devices available` so readiness waits fail fast with `DEVICE_UNAVAILABLE`.

### 2.3 Log-stream shutdown, truncation, and status clarity

1. **Clean start & shutdown (`src/observe/android/log-stream.ts`, `src/observe/ios/log-stream.ts`, `src/server.ts`)**:
   - Serialize per-session `start_log_stream` and `stop_log_stream` operations and await WriteStream `'open'` (`flags: 'w'`) on `/tmp/mobile-debug-*-log-<sessionId>.ndjson` before spawning the stream subprocess so overlapping calls cannot orphan children and restarted sessions never replay stale logs or crashes from prior runs.
   - Track terminal session metadata (`'active' | 'stopped' | 'exited'`) in memory (`bounded` to the 100 most recent stopped/exited session IDs), while retaining all owned temp-file paths in `ownedAndroidLogFiles` / `ownedIOSLogFiles` across evictions. When `proc` closes without `stop_log_stream`, mark `'exited'`.
   - Export `shutdownLogStreams({ finalExit?: boolean })` for Android and iOS and invoke `ToolsObserve.shutdownLogStreams({ finalExit: true })` inside `src/server.ts` `shutdown()` (rejecting new starts during final exit, draining in-flight per-session queues, sending `SIGTERM` then `SIGKILL` within 1000 ms, closing write streams, and unlinking all owned temp files created by this process).
2. **Status fields on `read_log_stream` / `stop_log_stream`**:
   - `read_log_stream` preserves `{ entries, crash_summary }` and adds `stream_status: 'active' | 'stopped' | 'exited' | 'untracked' | 'not_found'` (plus `device` when known). Direct file-only reads in unit tests without `start_log_stream` report `stream_status: 'untracked'` while still returning parsed `entries` (preserving `test/unit/observe/logstream.test.ts`).
   - `stop_log_stream` preserves `{ success: true }` and adds `stopped: boolean` (`true` only when an active child was running) and `stream_status: 'stopped' | 'not_found'`.

### 2.4 Latency harness interruption reporting (`test/device/automated/latency/end-to-end.ts`)

- In `finally`, preserve any primary `fatal` code captured from the run (`fatal ??= 'CLEANUP_FAILED'`) and record `cleanup_error: 'CLEANUP_FAILED'` when `!cleanup.server || !cleanup.fixture`, so `INTERRUPTED` or `TRANSPORT_OR_RESPONSE_FAILED` is never overwritten when the emulator disappears before `pm clear` / `uninstall`.

### 2.5 Recovery workflow documentation & skill guidance

- Document a concise post-interruption recovery checklist in `docs/tools/system.md`, `docs/tools/manage.md`, `docs/tools/observe.md`, and synced `agent-plugin` `SKILL.md`:
  1. Call `get_system_status` and `list_devices` for device and AVD status, and inspect session status via session-owning tools (`read_log_stream` for `stream_status`, `get_debugger_state`, `get_system_trace_status`, `get_interaction_diagnostics`) to classify resources: **online targets** (`state: "device"`), **offline/unauthorized/no-permissions targets**, **stopped emulators with retained AVDs** (`android.avds.runningSerials !== null`, intended AVD in `android.avds.configured`, and no running emulator instance owning that AVD name), **absent vs unknown AVDs** (`available: true` with intended AVD absent from `configured` vs `available: false` unknown), and **unrecoverable ephemeral MCP sessions/handles** (`elementId` may return `STALE_REFERENCE`; always acquire a fresh handle, `snapshot_session_id` -> `PRECONDITION_UNAVAILABLE` with `condition.reason: "SESSION_MISMATCH"`, `interactionDiagnostics` -> `SESSION_MISMATCH`, `debug_session_id`, `trace_id`, non-`active` `log_stream`).
  2. Always pin the intended `deviceId` (or `prefer: "emulator"` during discovery) before acting—never omit `deviceId` when a stopped emulator leaves a physical phone (`Pixel 9 Pro`) as the sole remaining online Android device.
  3. Boot/restart only the missing owned emulator/session externally; do not touch unrelated emulators, physical phones, or user-owned sessions.
  4. Capture fresh app-state evidence (`get_ui_tree`, `capture_screenshot`, or `get_app_readiness`) before launching or interacting; never replay pre-interruption actions whose delivery outcome is unknown.

## 3. Security, privacy, and platform impact

- **Android vs iOS**: `get_system_status` AVD/device improvements and `listAndroidDevices` state filtering target Android; log-stream shutdown, truncation, and `stream_status` apply symmetrically to Android and iOS; iOS simulator discovery contracts remain unchanged.
- **Security & privacy**: `android.avds.configured` exposes only local AVD profile names (`~/.android/avd`), and `android.devices` exposes the same local ADB serials already returned by `list_devices` and `appInstallations`. Log streams write app logs to private temporary files. Graceful shutdown removes owned files. Forced termination can leave those files behind. Physical `Pixel 9 Pro` is never woken, unlocked, installed on, or mutated.

## 4. Acceptance criteria

1. **Ownership & diagnostic distinction**: `get_system_status` succeeds (`logsAvailable: true`) with multiple Android devices when at least one is online, reports per-device ADB states (`connected`, `offline`, `unauthorized`), and reports `android.avds` (`available`, `configured`, `runningSerials`) distinguishing stopped retained AVDs from AVDs absent from the queried inventory and unavailable inventory.
2. **Safe offline/ambiguous target resolution**: `list_devices` reports `state` on Android entries, preserves `simulator: true` on `offline` `emulator-*` serials without hanging on `getprop`, and `resolveTargetDevice` rejects `offline`/`unauthorized` targets rather than selecting or misclassifying them.
3. **Owned log-stream cleanup & status**: `start_log_stream` opens a fresh private file for each start; `read_log_stream` and `stop_log_stream` report `stream_status`; server `shutdown()` terminates active log-stream children and removes owned temp files.
4. **Harness primary-failure retention**: `end-to-end.ts` preserves primary `fatal` codes (`INTERRUPTED`, `TRANSPORT_OR_RESPONSE_FAILED`) when post-interruption cleanup fails on a missing emulator.
5. **Documented recovery & isolated emulator verification**: Tool docs, `CHANGELOG.md`, and synced `SKILL.md` document the pin-first, fresh-observation recovery workflow; `npm run verify` passes, and an isolated lifecycle check on `emulator-5554` (`Pixel_9_Pro` AVD) verifies active session → emulator stop (`adb -s emulator-5554 emu kill`) → stopped-AVD/lost-session detection → headless reboot → fresh state recovery, while leaving the physical `Pixel 9 Pro` untouched.
