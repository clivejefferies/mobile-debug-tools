# Issue 113 investigation

Date: 2026-12-05. Scope: Android (`emulator-5554` and physical `Pixel 9 Pro`).
Source: [issue #113](https://github.com/clivejefferies/mobile-debug-tools/issues/113).
Process: lightweight correction restoring existing stability behaviour; remaining
contract and budget work follows the [pending intent](intent.md).

## Environment and build identity

- **Connected Antigravity plugin**: `mobile-debug-tools` `0.0.5`, configured to run
  `npx --yes mobile-debug-mcp@0.35.0 server` (`mcp_config.json`). Version `0.35.0`
  predates `0.37.0` compact interaction outcomes, `get_interaction_diagnostics` and
  device-readiness blockers, as well as #109 (`3020051`) and #110 (`3370da2`,
  `35cd6a2` streamed Android accessibility dumps).
- **Local checkout under test**: commit `54e2e904decc7eae08054d2a471627d5858a8ac3`
  plus the lightweight wait-stability fix below, built to `dist/server.js` (MCP
  version `0.37.0`, SHA-256
  `0b6c1b9f070bf3fe00fe149ac0cf3128740304b1671ca7a8e4579e3f74966104`, Node
  `v23.11.0`, ADB `1.0.41` / `37.0.3-16887417`).
- **Connected Android targets**:
  - Emulator: `emulator-5554` (`sdk_gphone64_arm64`, Android `16`, API `36`,
    `simulator: true`, awake/unlocked).
  - Physical phone: `adb-51181FDAP0031Y-gxy7FO._adb-tls-connect._tcp`
    (`Pixel 9 Pro`, Android `17`, API `37`, `simulator: false`, wireless ADB TLS,
    asleep/locked).

## Confirmed local stability defects and lightweight correction

At source baseline `54e2e904decc7eae08054d2a471627d5858a8ac3`, injected-clock
checks reproduced two stability bugs without native I/O:

- `waitForUI` accepted matching sample → failed read → matching sample as
  consecutive success (three acquisitions). It now resets `stable = 0` on error and
  requires two consecutive valid matches after a failure.
- `waitForUIChange` retained a candidate stability window across a thrown read
  failure, reporting success at `900 ms`. With a `600 ms` window and `300 ms`
  sampling, it now restarts the window and succeeds at `1500 ms`.
- Returned error trees (`tree.error`) were accepted as empty observations. Both
  waits now reject them so failed reads cannot satisfy `not_exists`.

Regression: `test/unit/interact/wait-observation-interruption.test.ts` (PASS for
both thrown and returned errors; `npm run verify` PASS).

## Physical Pixel 9 Pro coverage (read-only)

Per repository safety rules (`test/device/manual/interact/readiness.manual.ts`,
`test/device/automated/observe/device-readiness.android.smoke.ts`), no apps were
installed, launched, woken, unlocked or tapped on the user's asleep/locked phone.
Interactive transition fixtures were restricted to disposable `emulator-5554`;
interactive physical-device journeys remain blocked unless an unlocked disposable
test phone is designated.

Recorded against `dist/server.js` over MCP stdio (`2026-12-05T23:07:08Z`–`23:07:47Z`):

- **Omitted `deviceId` multi-device selection (`P1`)**:
  `get_app_readiness({ platform: "android", timeoutMs: 15000 })` (`886 ms`)
  **silently selected the asleep/locked `Pixel 9 Pro`** over awake/unlocked
  `emulator-5554` because `selectDevice` (`src/utils/resolve-device.ts`) prefers a
  single physical device whenever `deviceId` is omitted.
- **Explicit readiness and bounded timeout (`P2a`, `P2b`, `P3`)**:
  - `get_app_readiness` (`759 ms`): PASS, reported `readiness.state: "unknown"`,
    `DEVICE_BLOCKED`, and `device_readiness` blockers `["DEVICE_ASLEEP", "DEVICE_LOCKED"]`.
  - `wait_for_app_ready` (`timeoutMs: 15000` → `15,005 ms`; `timeoutMs: 150` →
    `166 ms`): PASS bounded negative waits, returning `failure_code: "READINESS_TIMEOUT"`,
    `sample_count: 0`, `DEADLINE_EXCEEDED`, and retaining `device.id`.
- **Default vs `requireReady: true` UI wait deadlines (`P4a`–`P4c`)**:
  - `wait_for_ui` (`selector: { text: "issue113-impossible-target-93812" }`,
    `condition: "visible"`, `timeout_ms: 1000`): **FAIL** deadline and classification —
    ran **`10,942.7 ms`** (10.9x budget), returned `error.code: "ELEMENT_NOT_FOUND"`
    (`observed 0 match(es)`), omitted `device`, and omitted `DEVICE_ASLEEP` /
    `DEVICE_LOCKED` blockers.
  - Same call with `requireReady: true` (`timeout_ms: 1000` → `1,004.2 ms`, `1` poll;
    `timeout_ms: 10000` → `10,005.6 ms`, `14` polls): **PASS** deadline and blocker
    visibility (`error.code: "TIMEOUT"`, `readiness.state: "unknown"`,
    `DEVICE_BLOCKED`, `DEADLINE_EXCEEDED`), **FAIL** target identity retention
    (`device` omitted from response).

## Emulator `emulator-5554` isolated transition and timeout journeys

Executed against `dist/server.js` over MCP stdio (`2026-12-05T23:11:08Z`–`23:14:42Z`)
using disposable APK `tools.mobiledebug.transitionprobe113` (`Probe 113`, verified
absent beforehand, uninstalled in `finally`, temp build directory removed, and prior
foreground package `com.ideamechanics.modul8.dev` restored).

1. **Delayed onboarding gate reaching expected screen (`E1`, PASS)**:
   - `tap_element` (`verificationMode: "none"`, `responseMode: "compact"`,
     `23:12:02.871Z`, `3,369 ms`) returned `success: true`,
     `delivery_status: "delivered"`, `dispatch_started: true`,
     `lifecycle_state: "pending_verification"`,
     `observed_state: { status: "unknown", reason: "NO_POST_ACTION_OBSERVATION" }`,
     and `evidence.device.id: "emulator-5554"`.
   - Timestamped screenshot `e1-during-delayed-gate.png` (`23:12:06.240Z`, `1,618 ms`)
     captured `"Checking onboarding..."` with a visible `ProgressBar`, confirming tap
     delivery preceded destination arrival.
   - `wait_for_ui({ selector: { text: "Onboarding Complete" }, condition: "visible", timeout_ms: 20000, requireReady: true })`
     (`23:12:14.703Z`, `5,649 ms`, `2` polls) converged on `"Onboarding Complete"`
     with `readiness.state: "settled"`, confirmed by `e1-after-delayed-gate.png`
     (`23:12:20.353Z`, `966 ms`).
2. **Settled `"Session no longer active"` gate never reaching `"Home Dashboard"` (`E2`, CONFIRMED GAP)**:
   - After tapping `"Expired Gate"` (`907 ms`), `wait_for_app_ready({ timeoutMs: 15000 })`
     succeeded (`8,198 ms`, `3` samples, `readiness.state: "settled"`) while the UI
     settled on `"Session no longer active"` (`e2-expired-session-settled.png`,
     `23:12:33.946Z`) — demonstrating that settled UI alone never proves reaching the
     expected destination or backend completion.
   - Waiting for `"Home Dashboard"` on that settled screen showed two gaps:
     - Default `wait_for_ui` (`timeout_ms: 6000`) overran to **`8,552.8 ms`**
       (`ELEMENT_NOT_FOUND`, `3` polls, no `device` field).
     - `wait_for_ui` (`timeout_ms: 8000`, `requireReady: true`) respected `8,002.9 ms`
       and reported `readiness.state: "settled"` (`sample_count: 3`,
       `stable_for_ms: 5148.9`, `matched_count: 0`), yet still returned
       `error: { code: "TIMEOUT", message: "Readiness predicate wait did not complete" }`
       — the same `error.code` and message used when zero samples were read — and
       omitted `device`.
3. **Induced native transition-time `uiautomator` read failure and recovery (`E3`, PASS recovery)**:
   - Driving `TYPE_WINDOW_CONTENT_CHANGED` every `50 ms` for `12 s` (`Busy 12s`)
     reproduced native `uiautomator dump` non-idle failure without mocks:
     `get_ui_tree` (`23:12:58.527Z`, `14,620 ms`) logged
     `Attempt 1 failed: Error: Empty or invalid UI dump` at `23:13:10.504Z` (~12.0s),
     then recovered on retry Attempt 2 after the transition ended, observing
     `"Busy Transition Complete"` (`e3-busy12s-recovered.png`, `23:13:13.147Z`).
4. **Active 35s transition: bounded `requireReady` vs unbounded default overrun and subprocess cleanup (`E4`, CONFIRMED DEFECTS)**:
   - `wait_for_ui` (`timeout_ms: 2500`, `requireReady: true` → `2,527.4 ms`,
     `sample_count: 0`, `readiness.state: "unknown"`, `DEADLINE_EXCEEDED`) and
     `wait_for_ui_change` (`timeout_ms: 2500`, `requireReady: true` → `2,524.1 ms`,
     `reason: "timeout"`) bounded in-flight `adb shell uiautomator dump` calls. Host
     `ps aux` and emulator `adb shell ps -A` confirmed **zero lingering `uiautomator`
     subprocesses** afterward. (`wait_for_ui_change` reported `sample_count: 1`
     because `collectGetUITree` turned `ACTION_TIMEOUT` into `tree.error`, invoking
     `tracker.unavailable()`.)
   - Default `wait_for_ui` (`timeout_ms: 1500` without `requireReady`, `23:13:26.264Z`)
     **overran to `36,886.2 ms` (24.6x budget)** across two failed ~12.5s dumps and a
     third dump completing after the 35s animation stopped — then returned
     **`error.code: "ELEMENT_NOT_FOUND"` (`observed 1 match(es)`) simultaneously with
     `observed.condition_satisfied: true`** because only one matching sample (`stable = 1 < 2`)
     was collected after `deadline` had already expired.
   - A fresh `get_ui_tree` (`3,021 ms`) and `capture_screenshot` (`659 ms`,
     `e4-fresh-observation-after-timeout.png`) immediately confirmed
     `"Busy Transition Complete"`.
5. **Action delivery vs verification timeout matrix and duplicate-tap safety (`E5`, CONFIRMED DEFECTS)**:
   - `tap` with `verificationMode: "light"`, `verificationTimeoutMs: 1500`,
     `responseMode: "compact"` (`2,445 ms`): **PASS** — reported `success: true`,
     `delivery_status: "delivered"`, `dispatch_started: true`,
     `verification: { mode: "light", status: "unavailable" }`,
     `observed_state: { status: "unknown", reason: "OBSERVATION_UNAVAILABLE" }`, and
     `verification_diagnostic: { code: "VERIFICATION_UNAVAILABLE", retryable: true }`.
   - `tap` with `verificationMode: "full"`, `actionTimeoutMs: 5500`,
     `responseMode: "compact"` (`5,528 ms`, timeout **after** dispatch): **DEFECT** —
     post-tap `uiFingerprintAfter` timed out with `ACTION_TIMEOUT`, but
     `collectGetUITree` and `captureActionFingerprint` swallowed `ACTION_TIMEOUT` into
     `uiFingerprintAfter: null`, so the compact response claimed `success: true` and
     **`verification: { mode: "full", status: "observed" }`** instead of reporting
     unavailable/timed-out post-verification (`get_interaction_diagnostics` resolved
     in `5.3 ms` without replaying input, showing `ui_fingerprint_after: null`).
   - `tap` with `verificationMode: "full"`, `actionTimeoutMs: 2000`,
     `responseMode: "compact"` (`2,060 ms`, timeout **before** dispatch during active
     transition): **DEFECT** — `captureActionFingerprint` consumed the `2000 ms` budget
     and swallowed `ACTION_TIMEOUT`; `listAndroidDevices()` (`src/utils/android/utils.ts`)
     then hit `remainingBudget()`, caught `ACTION_TIMEOUT` and returned `[]`, causing
     `resolveTargetDevice` to fail with **`failure_code: "UNKNOWN"` and
     `"Error: Device 'emulator-5554' not found for platform android"`** (while
     preserving `dispatch_started: false`, `delivery_status: "not_delivered"`,
     `retryable: true`).

Raw evidence JSON and screenshots: conversation scratch `issue113-device-evidence.json`
and `evidence/*.png` (plus initial exploratory `/tmp/issue113-local-device.json`).

## Audit conclusions: implementation vs guidance vs caller usage

- **Caller / installed-version factors**:
  - Installed plugin `0.0.5` was pinned to `mobile-debug-mcp@0.35.0` without #109/#110
    or `0.37.0` compact diagnostics/readiness blockers.
  - Omitting `deviceId` when both a physical Pixel and emulator(s) are connected
    routes calls to the physical phone even when it is asleep and locked.
- **Confirmed implementation defects (for Stage 2 specification)**:
  1. **Swallowed `ACTION_TIMEOUT` in Android observation/discovery helpers**:
     `collectGetUITree` (`src/observe/android/ui-tree.ts`), `listAndroidDevices` and
     `getScreenResolution` (`src/utils/android/utils.ts`) catch `ACTION_TIMEOUT`
     instead of propagating budget expiry. This causes pre-dispatch `full`
     verification timeouts to report `"Device ... not found"` (`UNKNOWN`),
     post-dispatch `full` verification timeouts to report
     `verification.status: "observed"` with `ui_fingerprint_after: null`, and
     `wait_for_ui_change` (`requireReady: true`) to count timed-out reads as failed
     samples.
  2. **Unbounded default UI waits**: `handleWaitForUI`, `handleWaitForUIChange` and
     `handleExpectElementVisible` (`src/server/handlers/interact.ts`) do not run under
     `runWithBudget` unless `requireReady: true`, allowing `10x–25x` deadline overruns.
  3. **Ambiguous wait timeout classifications**: `waitForUI` reports
     `ELEMENT_NOT_FOUND` on zero completed reads and even when `condition_satisfied: true`
     on a single late sample (`stable === 1`), while `requireReady: true` reports generic
     `TIMEOUT` ("Readiness predicate wait did not complete") even when UI is `settled`
     and `0` matches were observed across multiple samples.
  4. **Missing target `device` on wait/assertion responses**: `wait_for_ui`,
     `wait_for_ui_change` and `expect_element_visible` omit resolved `device` context.
- **Guidance clarifications**:
  - Document in `docs/tools/TOOLS.md` and `mobile-debug-mcp` skill that explicit
    `deviceId` is mandatory when multiple devices are connected, and that
    `verification_diagnostic.retryable: true` authorises a fresh observation — never
    re-dispatching an action where `dispatch_started: true`.
