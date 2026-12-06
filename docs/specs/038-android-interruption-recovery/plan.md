# Plan 038 — Android interruption resource visibility, lifecycle cleanup, and recovery workflow

- **Intent**: [intent.md](intent.md)
- **Investigation**: [investigation.md](investigation.md)
- **Specification**: [spec.md](spec.md)
- **Approvals**:
  - Stage 1 (`intent.md`): Approved on 2026-12-06 (`"Approve Intent 038 with all 4 lifecycle/reporting fixes + recovery workflow docs & skill guidance"` + headless `Pixel_9_Pro` AVD verification on `emulator-5554`).
  - Stage 2 (`spec.md`): Approved on 2026-12-06 (`"lets do it"`).

## 1. Implementation checklist

- [x] **Android status & AVD inventory** (`src/system/android.ts`, `src/system/android-status.ts`, `src/system/model.ts`):
  - Scope multi-device `logcat -d -t 1` probes via `execFileSync` with `-s <onlineSerial>` (preferring simulator targets first and falling back across online targets); skip `logcat` probe when zero online rows exist without emitting a false `"Log access failed"` issue.
  - Populate `android.devices` with real ADB rows (`id`, `state`, `adbState`, `simulator`) and add best-effort `android.avds: { available, configured, runningSerials }` via `emulator -list-avds` (`EMULATOR_PATH`, SDK root, `adb` parent SDK, or `PATH`).
- [x] **Android `list_devices` & `resolveTargetDevice` state guards** (`src/types.ts`, `src/utils/android/utils.ts`, `src/utils/resolve-device.ts`, `src/observe/readiness.ts`):
  - Add optional `state?: string` on `DeviceInfo`; skip `getprop`/`pm path` on non-`device` rows while preserving `simulator: true` on `emulator-*` serials.
  - Reject explicit `offline`/`unauthorized` Android targets in `resolveDevice`, exclude non-online Android entries in `selectDevice` (with explicit error when only non-online entries exist), and match those messages in `isDeviceUnavailable`.
- [x] **Owned log-stream lifecycle & shutdown** (`src/observe/android/context.ts`, `src/observe/android/log-stream.ts`, `src/observe/ios/context.ts`, `src/observe/ios/log-stream.ts`, `src/observe/android.ts`, `src/observe/ios.ts`, `src/observe/index.ts`, `src/server.ts`, `src/observe/snapshot-collection.ts`):
  - Truncate NDJSON temp files (`flags: 'w'`) on `start_log_stream`, track bounded terminal states (`'active' | 'stopped' | 'exited'`), report `stream_status` on `read_log_stream` and `stopped`/`stream_status` on `stop_log_stream`, avoid reading stale `'untracked'` files during `capture_debug_snapshot` when no active/known session was requested, and terminate/unlink owned streams in `src/server.ts` `shutdown()`.
- [x] **Latency harness primary-failure preservation** (`test/device/automated/latency/end-to-end.ts`):
  - Preserve primary `fatal` reason (`fatal ??= 'CLEANUP_FAILED'`) and record `cleanup_error: 'CLEANUP_FAILED'` separately when cleanup fails after emulator loss or `SIGINT`.
- [x] **Documentation, `CHANGELOG.md`, and synced skills** (`docs/tools/system.md`, `docs/tools/manage.md`, `docs/tools/observe.md`, `docs/CHANGELOG.md`, `agent-plugin/skills/mobile-debug-mcp/SKILL.md` + `npm run sync:agent-plugin`):
  - Document the post-interruption recovery checklist, AVD/device-state fields, and log-stream status/shutdown semantics.
- [x] **Automated unit & isolated emulator verification**:
  - Add unit coverage (`test/unit/system/android-interruption-status.test.ts`, `test/unit/observe/logstream-lifecycle.test.ts`, and `test/unit/utils/resolve_device.test.ts`), run `npm run verify`, and run isolated `emulator-5554` (`Pixel_9_Pro` AVD) interruption/restart verification without touching the physical `Pixel 9 Pro`.

## 2. Verification matrix

| Acceptance Criterion | Verification Method & Command | Expected Outcome | Result |
| --- | --- | --- | --- |
| 1. `get_system_status` multi-device `logcat` & AVD/device state | `npx tsx test/unit/system/android-interruption-status.test.ts` + live `get_system_status` on Mac with physical Pixel + stopped/running `Pixel_9_Pro` AVD | Multi-device `logsAvailable: true`; `android.devices` reflects actual states; `android.avds` distinguishes retained stopped AVDs vs empty/unavailable AVDs | **Pass** — multi-device `logsAvailable: true` verified both with fake ADB and live (`adb-51181FDAP0031Y-...` + `emulator-5554`, preferring local simulator before sleeping wireless phone); `android.avds` reported `configured: ["Pixel_9_Pro"]` with `runningSerials: ["emulator-5554"]` while running and `[]` after `emu kill`. |
| 2. `list_devices` & `resolveTargetDevice` `offline`/`unauthorized` safety | `npx tsx test/unit/utils/resolve_device.test.ts` + `android-interruption-status.test.ts` | `offline` `emulator-5554` skips `getprop`, keeps `simulator: true`, is rejected when targeted explicitly, and excluded from `selectDevice` | **Pass** — zero `getprop`/`pm` calls on `offline` `emulator-5554`, `simulator: true` preserved, explicit `deviceId` and `prefer: "emulator"` fail fast with `isDeviceUnavailable`-recognized errors. |
| 3. Log-stream truncation, `stream_status`, and `server.ts` shutdown cleanup | `npx tsx test/unit/observe/logstream-lifecycle.test.ts` + `npx tsx test/unit/observe/logstream.test.ts` + live `S3`–`S5` | Fresh `start_log_stream` truncates prior file; `read_log_stream` reports `active` / `exited` / `stopped` / `untracked` / `not_found`; `SIGTERM` server shutdown kills child & unlinks temp file | **Pass** — stale crash file truncated on start, `capture_debug_snapshot` falls back to `get_logs` when stream is non-active, live `emu kill` transitioned `stream_status` `active` → `exited`, and `SIGTERM` on `dist/server.js` terminated child & unlinked `/tmp/mobile-debug-log-*.ndjson`. |
| 4. Harness primary-failure retention | `npx tsx test/unit/system/android-interruption-status.test.ts` | Primary `INTERRUPTED` / `TRANSPORT_OR_RESPONSE_FAILED` preserved when cleanup fails; `cleanup_error: 'CLEANUP_FAILED'` recorded | **Pass** — `fatal ??= 'CLEANUP_FAILED'` and `cleanup_error` verified. |
| 5. Repo quality gates & isolated `emulator-5554` lifecycle check | `npm run verify` + isolated `emulator-5554` (`Pixel_9_Pro` AVD, Android 16 / API 36, `mobile-debug-mcp@0.38.0` source build) | `npm run verify` passes; physical `Pixel 9 Pro` untouched; stopped AVD vs running emulator & unrecoverable session statuses verified end-to-end | **Pass** — `npm run verify` passed (`eslint`, `check:quality`, `check:architecture` 790 edges, `tsc`, all unit suites, `check:agent-plugin`); live `emulator-5554` check verified active session → `emu kill` → `stream_status: "exited"` & `runningSerials: []` with `configured: ["Pixel_9_Pro"]` → Server 1 `SIGTERM` cleanup → Server 2 `STALE_REFERENCE` rejection → headless reboot → `wait_for_app_ready` (`settled`) → fresh `get_ui_tree` (16 elements), with physical `Pixel 9 Pro` untouched. |
