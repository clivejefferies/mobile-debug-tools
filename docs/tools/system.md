# Environment diagnostics

[Documentation](../README.md) · [Tool reference](TOOLS.md)

Check local toolchains and connected devices before building, installing, or
interacting with an app. If discovery cannot find a tool, configure the relevant
[path override](../../README.md#environment-setup), then check again. Once the
required platform is available, continue with [device selection](manage.md#list_devices).

## get_system_status
A fast, non-throwing healthcheck that inspects key dependencies and connections required for mobile debugging.

Android installation checks use `MCP_TARGET_PACKAGE` then `MCP_TARGET_APP_ID`.
`appInstallations` contains device-specific installed/absent/unknown observations
with app ID, device ID, scope and timestamp. Legacy `appInstalled` is omitted
unless exactly one device has a conclusive result. Missing context and failed
queries never establish absence; these fields do not report iOS installation.

Input:

```
{}
```

Response (selected fields):

```json
{
  "success": true,
  "status": "ready",
  "adbAvailable": true,
  "adbVersion": "8.1.0",
  "devices": 1,
  "deviceStates": "1 device",
  "logsAvailable": true,
  "envValid": true,
  "issues": [],
  "appInstalled": true,
  "iosAvailable": true,
  "iosDevices": 1,
  "summary": {
    "overall": "ready",
    "android": {
      "ready": true,
      "summary": "1 Android device(s) connected; log access available",
      "blockers": []
    },
    "ios": {
      "ready": true,
      "summary": "1 iOS simulator(s) booted",
      "blockers": []
    },
    "gradle": {
      "ready": true,
      "summary": "No explicit Gradle JDK override detected",
      "blockers": [],
      "suggestedFixes": []
    }
  }
}
```

The response is additive: the existing flat fields remain available, and the nested `host`, `android`, and `ios` objects are added alongside them.

Checks performed (fast, best-effort):
- ADB availability and version (adb --version)
- Connected Android devices (`adb devices -l`), per-target ADB states (`android.devices`: `id`, `state`, `adbState`, `simulator`), and configured AVDs (`android.avds`: `available`, `configured`, `runningSerials` via `emulator -list-avds`, where `runningSerials` is `null` if `adb devices -l` discovery failed)
- Log access probe (`adb logcat -d -t 1`, scoped with `-s` when multiple Android targets are listed)
- Android environment variables and discovery order (`ADB_PATH`, then `ANDROID_SDK_ROOT`/`ANDROID_HOME`, then `PATH`; `EMULATOR_PATH` optional for AVD discovery)
- Optional: app installation check if MCP_TARGET_PACKAGE/MCP_TARGET_APP_ID is set (pm path)
- Basic iOS checks (`XCRUN_PATH`, `MCP_IDB_PATH`/`IDB_PATH`, and `simctl` booted-device discovery)

Behavior notes:
- Always returns structured JSON and never throws; any failures are surfaced in the `issues` array.
- `status` gives a quick overall gate: `ready`, `degraded`, or `blocked`.
- `summary.android`, `summary.ios`, and `summary.gradle` provide the fastest path to the actual blocker category.
- The public tool accepts an empty input object; it exposes no `fastMode` option.
- Probes are best-effort and can take longer when native tooling is slow.
- Useful to call at the start of an agent session to gate subsequent actions.

Usage guidance:
- Call before build/install flows to avoid wasted build attempts on misconfigured systems.
- Call early in a session when device or toolchain availability is uncertain.
- `success: false` can reflect issues on a platform you are not using. Inspect the
  relevant platform status and blockers before deciding whether to proceed.

Recommended setup patterns:
- Default: let the server discover tools automatically from standard locations and call `get_system_status` first to confirm what is available.
- Android: set `ADB_PATH` only if you want to override the discovered `adb` binary, or set `ANDROID_SDK_ROOT`/`ANDROID_HOME` when discovery needs help finding `platform-tools/adb`.
- iOS: set `XCRUN_PATH` only if Xcode tools are not on `PATH`, and set `MCP_IDB_PATH` or `IDB_PATH` only when `idb` lives outside the default search paths.

## Recovering after an Android interruption

`mobile-debug-mcp` never creates, boots, kills, or deletes emulators or AVDs; on server exit (`SIGINT`, `SIGTERM`, or client disconnect), it detaches/stops owned debugger, system-trace, and log-stream sessions and discards in-memory UI handles (`elementId`), `snapshot_session_id` baselines, and `interactionDiagnostics` entries.

After an interruption where an emulator or test session may have disappeared:

1. **Rediscover before acting**: Call `get_system_status` and `list_devices` (`platform: "android"`, optional `appId`) for device and AVD status, and inspect active sessions with their session-owning tools (`read_log_stream` for `stream_status`, `get_debugger_state`, `get_system_trace_status`, and `get_interaction_diagnostics`) to distinguish:
   - **Online targets**: `state: "device"` in `list_devices` / `state: "connected"` in `android.devices`.
   - **Offline, unauthorized, or no-permissions targets**: Read `state` in `list_devices` or `adbState` in `android.devices`. A no-permissions target has `state: "degraded"` in `android.devices`. Targeting any of these devices fails until it is online.
   - **Stopped emulator with retained AVD**: `android.avds.runningSerials !== null` (confirming `adb devices -l` discovery succeeded), `android.avds.configured` lists the intended AVD on disk, and no running emulator instance owns that AVD name (`runningSerials` lists ADB serials rather than AVD names, and an AVD restarted on another port changes serial; when `runningSerials === null`, treat emulator state as unknown and retry discovery before restarting).
   - **Absent AVD vs unknown AVD inventory**: `android.avds.available: true` with the intended AVD absent from `android.avds.configured` indicates that AVD is absent from the queried inventory; `android.avds.available: false` (`configured: []`) means AVD inventory is unknown, not deleted.
   - **Lost MCP sessions/handles**: Prior `elementId` (may return `STALE_REFERENCE`; acquire a fresh handle), `snapshot_session_id` (`PRECONDITION_UNAVAILABLE` with `condition.reason: "SESSION_MISMATCH"`), `interactionDiagnostics` (`SESSION_MISMATCH`), `debugSessionId` (`DEBUGGER_NOT_FOUND` / `DEBUGGER_DISCONNECTED`), `traceId` (`TRACE_NOT_FOUND`), and non-`active` `log_stream` sessions (`stream_status` is `exited`, `stopped`, `untracked`, or `not_found`) are unrecoverable across restarts and cannot be resumed automatically.
2. **Pin the intended `deviceId`**: If an emulator stopped while a physical phone remains attached, omitting `deviceId` would select the remaining online phone. Always pass the intended `deviceId` explicitly (and leave unrelated emulators, physical devices, and user-owned sessions untouched).
3. **Restart only required owned resources**: If your owned test AVD is stopped on disk, boot only that AVD externally (for example `emulator -avd <name> -port 5554 -no-window -no-snapshot-save`), wait for `adb` state `device`, and start fresh MCP observation/debugger/trace/log-stream sessions as needed.
4. **Capture fresh app-state evidence**: Call `get_ui_tree`, `capture_screenshot`, or `get_app_readiness` on the pinned `deviceId` before launching or interacting. Never automatically replay a pre-interruption tap or journey step whose delivery outcome is unknown.
