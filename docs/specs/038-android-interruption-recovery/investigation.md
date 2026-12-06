# Investigation 038 — Android interruption ownership and lifecycle findings

- **Date**: 2026-12-06
- **Checkout**: branch `bugfix/interruption` at `66eb9aa` (`mobile-debug-mcp@0.38.0`)
- **Observed host topology (read-only)**:
  - `adb devices -l`: `adb-51181FDAP0031Y-gxy7FO._adb-tls-connect._tcp` (`Pixel_9_Pro`, physical `device`) online; `emulator-5554` not running.
  - `emulator -list-avds`: `Pixel_9_Pro` AVD remains present on disk (stopped emulator, **not** a deleted AVD).

## 1. Missing report evidence vs established repository evidence

Issue `#114` did not include the original signal, launcher, or lifecycle logs. However, repository benchmark artifacts (`docs/benchmarks/end-to-end-latency/investigation.md`, `baseline-attempt-1.json`, `baseline.json`) record two concrete Android interruption events on `Pixel_9_Pro` (`emulator-5554`, Android 16 / API 36, Darwin arm64):

1. **Emulator process crash / exit (`code 139`)**: QEMU recorded graphics-buffer errors and main/CPU-thread hangs before `emulator-5554` disappeared mid-run. Both owned MCP server POSIX process groups (`OwnedTransport`) exited cleanly on harness teardown, while `Pixel_9_Pro` AVD remained intact on disk and was later cold-booted via `emulator -avd Pixel_9_Pro -port 5554 -no-window -no-snapshot-save`.
2. **Disposable CI / external harness teardown**: `.github/workflows/ci.yml` uses `reactivecircus/android-emulator-runner@v2` (`force-avd-creation: true`), which owns creating and deleting disposable AVDs at job end/cancellation. Local operators or scripts running `emulator -avd ...` in the foreground process group lose the running emulator when `SIGINT`/`SIGTERM`/`SIGHUP` hits the group.

## 2. Resource ownership matrix

| Resource | Owner | Behaviour on server `SIGINT`/`SIGTERM`/EOF | Behaviour when `emulator-5554` stops/disconnects | Recoverability |
| --- | --- | --- | --- | --- |
| Running emulator process (`emulator-5554`) | External launcher / operator / CI runner (`src/` has zero `emulator` or `avdmanager` spawns) | Untouched by MCP server | Process gone from `adb devices -l` | Rebootable if AVD exists on disk |
| AVD image on disk (`~/.android/avd/*.avd`) | User SDK / CI runner | Untouched by MCP server | Retained unless external launcher passed `-wipe-data` or deleted AVD | Inspectable via `emulator -list-avds` |
| Debugger session (`debug_session_id`) | `DebuggerSessions` (`src/debugger/sessions.ts`) + `src/server.ts` | `shutdown()` detaches JDI/LLDB worker & removes owned `adb forward`; lost (`DEBUGGER_NOT_FOUND`) in new server | Transitions to `disconnected` (`DEBUGGER_DISCONNECTED`, `reason: "transport_lost"` / `"process_exit"`) | Unrecoverable; attach fresh session after device/app check |
| System trace (`trace_id`) | `SystemTraceSessions` (`src/observe/system-trace.ts`) + `src/server.ts` | `shutdown()` halts & deletes partial trace; lost (`TRACE_NOT_FOUND`) in new server | Stop/pull fails (`cleanup.status: "failed"`, `remaining_resources` listed) | Unrecoverable; start fresh trace after recovery |
| UI handles (`elementId`), `snapshot_session_id`, `interactionDiagnostics` | In-memory MCP server process | Lost on server exit (`STALE_REFERENCE`, `PRECONDITION_UNAVAILABLE` with `condition.reason: "SESSION_MISMATCH"`, `SESSION_MISMATCH`) | `resolveDevice` (`retainConnectedDeviceSnapshots`) prunes snapshot history on device resolution while a serial is absent; rebooting on the same serial does not automatically evict stored `elementId` entries in a surviving server process | Unrecoverable; never reuse pre-interruption `elementId`s—re-observe fresh UI |
| Log stream (`sessionId`) | `activeLogStreams` / `iosActiveLogStreams` | **Defect**: Not stopped in `src/server.ts` `shutdown()`; temp file left in `/tmp` | `adb logcat` exits on disconnect, but `read_log_stream` still reads stale `/tmp/*.ndjson` with no status | Unrecoverable; requires clean stop & status reporting |

## 3. Confirmed codebase defects

1. **`get_system_status` multi-device `logcat` failure and missing AVD/device-state clarity (`src/system/android.ts`, `src/system/android-status.ts`)**:
   - `execSync("${adbCmd} logcat -d -t 1")` omits `-s <serial>`, failing whenever `>1` Android entries exist in `adb devices` (`more than one device/emulator`) and falsely reporting `logsAvailable: false` / `"Log access failed"`.
   - `android.devices` masks serials as `android-device-1` and marks all devices `degraded` if any single target is `offline`/`unauthorized`.
   - Does not probe `emulator -list-avds`, so callers cannot distinguish **stopped emulator with retained AVD** (`Pixel_9_Pro`) from **no AVDs / deleted disposable AVD**.
2. **`listAndroidDevices` / `resolveTargetDevice` `offline` target handling (`src/utils/android/utils.ts`, `src/utils/resolve-device.ts`)**:
   - `listAndroidDevices` includes `offline` / `unauthorized` rows from `adb devices -l` without recording connection state; failed `getprop ro.kernel.qemu` defaults `simulator` to `false` (misclassifying an `offline` emulator as a physical phone) and leaves non-online entries eligible in `selectDevice`.
   - When `emulator-5554` stops while a physical phone remains connected, unpinned calls omitting `deviceId` see a single remaining online device and can target the physical phone unless `deviceId` (or `prefer: "emulator"`) is explicitly used.
3. **Log-stream orphan processes and stale `/tmp` replay (`src/server.ts`, `src/observe/android/log-stream.ts`, `src/observe/ios/log-stream.ts`)**:
   - `src/server.ts` `shutdown()` does not terminate active Android/iOS log streams.
   - `startLogStream` appends (`flags: 'a'`) to `/tmp/mobile-debug-log-<sessionId>.ndjson` instead of truncating, and Android `collectReadLogStream` reads leftover `/tmp` files for unknown `sessionId`s without reporting whether the stream is `active`, `stopped`, or `not_found`.
4. **Latency harness overwrites primary interruption cause (`test/device/automated/latency/end-to-end.ts:140`)**:
   - When `SIGINT` or emulator loss sets `fatal` (`INTERRUPTED` or `TRANSPORT_OR_RESPONSE_FAILED`), failed fixture cleanup on the missing emulator overwrites `fatal = 'CLEANUP_FAILED'`, hiding the root interruption reason (observed in `baseline-attempt-1.json`).
