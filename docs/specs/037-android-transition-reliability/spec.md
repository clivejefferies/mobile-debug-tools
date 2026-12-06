# Spec 037: Android transition reliability and timeout clarity

[Intent](intent.md) · [Investigation](investigation.md) · [Tool reference](../../tools/TOOLS.md)

Date: 2026-12-05.
Source: [issue #113](https://github.com/clivejefferies/mobile-debug-tools/issues/113).
Status: approved — initial scope authorised on 2026-12-05 (`"yes"`), extended scope authorised on 2026-12-06 (strict multi-device Android ambiguity rejection and ADB subprocess latency reductions).
Intent approval: maintainer accepted [intent.md](intent.md) in chat on 2026-12-05
(`"Accept intent.md scope and draft spec.md"`, `verification.status: "unavailable"`
for post-dispatch `full` timeouts, and `"use emulator"` for device verification).

## 1. Behaviour, scope, and exclusions

Bound UI synchronization deadlines, preserve `ACTION_TIMEOUT` across Android
observation/discovery helpers, separate unavailable or unsettled observations from
observed predicate mismatches, retain target `device` context on wait/assertion
responses, and remove duplicate-tap retry instructions from tool descriptions and
documentation.

Included:

- Existing wait Stability fix in `src/interact/waits/ui-wait.ts` and
  `src/interact/waits/ui-change-wait.ts` (resetting stability on thrown or
  returned-error trees; failed reads never satisfy `not_exists`).
- `ACTION_TIMEOUT` propagation and post-dispatch `verificationMode: "full"`
  degradation on action tools (`tap`, `tap_element`, `swipe`, `scroll_to_element`,
  `type_text`, `press_back`, `start_app`, `restart_app`).
- Bounded operation budgets and resolved `device` retention on `wait_for_ui`,
  `wait_for_ui_change`, and `expect_element_visible`.
- Accurate timeout classification across default and `requireReady: true` waits.
- Safe recovery guidance in MCP tool definitions, `docs/tools/TOOLS.md`, and
  synced agent-plugin skills.
- Strict multi-device Android ambiguity rejection in `resolveTargetDevice` when
  `>1` Android candidates remain after `prefer` and `appId` filtering.
- Targeted ADB discovery and metadata reuse so explicit-`deviceId` calls do not
  probe other attached Android devices, `getAndroidDeviceMetadata` reuses active
  resolved `DeviceInfo`, `collectGetUITree` overlaps `wm size` with Attempt 1 of
  `uiautomator dump`, and multi-poll waits pin their resolved device after Poll 1.

Excluded: helper APKs to bypass Android `/system/bin/uiautomator`'s built-in
`waitForIdle(1000, 10000)` quiet window, new MCP tool names or input parameters,
automatic action replay, emulator/device wake or unlock automation,
backend-completion inference, and unresponsive-app detection.

## 2. Public contracts and compatibility

Tool names and input schemas are unchanged. Compatibility impacts are intentional
and bounded below:

### 2.1 Action budget expiry (`actionHandler` and Android helpers)

1. **Propagate `ACTION_TIMEOUT` before dispatch**: `collectGetUITree`,
   `collectGetScreenFingerprint`, `listAndroidDevices`, `getAndroidDeviceMetadata`,
   and `getScreenResolution` must rethrow `Error('ACTION_TIMEOUT')` when the active
   `OperationBudget` has expired (`remainingBudget()` throws or `error` is
   `ACTION_TIMEOUT`), instead of returning `[]`, `{ width: 0, height: 0 }`, or a
   generic error object.
2. **Pre-dispatch timeout (`dispatch_started: false`)**: If budget expires during
   device resolution, target resolution, precondition check, or
   `ui_fingerprint_before`, return `success: false`,
   `failure_code: "ACTION_TIMEOUT"`, `dispatch_started: false`,
   `delivery_status: "not_delivered"`, `retryable: true`. Never misreport budget
   expiry as `"Device '<id>' not found"` (`UNKNOWN`).
3. **In-dispatch timeout (`dispatch_started: true`, action did not complete)**:
   Unchanged — `success: false`, `failure_code: "ACTION_TIMEOUT"`,
   `dispatch_started: true`, `delivery_status: "unknown"`, `retryable: false`.
4. **Post-dispatch `verificationMode: "full"` timeout or failed post-observation**:
   Once the underlying action returns `success: true`, catch `ACTION_TIMEOUT` (or
   read failure) during `ui_fingerprint_after` capture and post-action
   `observeDeviceReadiness` (falling back to
   `unknownDeviceReadiness('DEVICE_OBSERVATION_UNAVAILABLE')`). Preserve
   `success: true`, `delivery_status: "delivered"`, `dispatch_started: true`,
   `lifecycle_state: "pending_verification"`, and `ui_fingerprint_after: null`, and
   report `verification: { mode: "full", status: "unavailable" }` with
   `verification_diagnostic: { code: "VERIFICATION_UNAVAILABLE", retryable: true }`
   (and `observed_state.status: "unknown"` in `compact` mode). Only a non-null
   captured `ui_fingerprint_after` (or pre-existing internal `lifecycle_state: "verified"`
   without a failed `ui_fingerprint_after: null`) yields `verification.status: "observed"`
   or `"verified"`. Existing compact byte budgets in Spec 035 continue to apply.

### 2.2 Bounded default waits and resolved `device` retention

1. **Bounded acquisitions**: When called with `systemClock`, `handleWaitForUI`,
   `handleWaitForUIChange`, and `handleExpectElementVisible` must resolve the
   target device once (reusing `withResolvedDevice`) and bound device resolution,
   each hierarchy acquisition, and poll delays within `OperationBudget`:
   - `wait_for_ui`: bound device resolution + Attempt 1 by `timeout_ms`, and each
     subsequent retry attempt (`retry.max_attempts > 1`) by `timeout_ms` after
     `retry.backoff_ms`.
   - `wait_for_ui_change` and `expect_element_visible`: bound the full operation by
     `timeout_ms`.
   - If an **enclosing** parent `OperationBudget` (such as `run_journey` or
     `tap_element` selector resolution) expires, rethrow `ACTION_TIMEOUT` to that
     enclosing caller; if only the wait's own budget expires, return the tool's
     structured timeout payload. Injected fake clocks (`clock !== systemClock`)
     retain deterministic unit-test behaviour without wall-clock budgets.
2. **Resolved `device` field**: Include `device: { platform, id, osVersion?, model?, simulator? }`
   on `wait_for_ui` (both default and `requireReady: true`), `wait_for_ui_change`
   (both default and `requireReady: true`), and `expect_element_visible` whenever a
   target device was resolved or observed on a tree. Omit `device` only when
   validation fails before resolution (`INVALID_SELECTOR`, `INVALID_CONDITION`,
   `PLATFORM_NOT_SUPPORTED`) or device resolution itself fails (`DEVICE_UNAVAILABLE`).
   Default `wait_for_ui` continues to omit `readiness` unless `requireReady: true`.

### 2.3 Wait timeout classification (`wait_for_ui` and `wait_for_ui_change`)

1. **`wait_for_ui` (`status: "timeout"`)**: Track `valid_samples` (completed
   non-error tree observations). On timeout:
   - **Zero valid observations (`valid_samples === 0`)**: return
     `error.code: "TIMEOUT"`, `observed.condition_satisfied: false`,
     `observed.matched_count: 0`, message `"UI observation did not complete within timeout"`.
   - **Predicate matched on latest valid sample (`s.met === true`) but unstabilized
     (`stable < 2`) or `requireReady: true` not yet `settled`**: return
     `error.code: "TIMEOUT"`, `observed.condition_satisfied: true` (preserving
     Spec 021), with message distinguishing insufficient consecutive samples vs
     unsettled UI readiness.
   - **Valid observation(s) with predicate unmet (`valid_samples >= 1 && !s.met`)**:
     - If `requireReady` is not `true`, or `requireReady === true` and
       `tracker.ready === true` (`readiness.state === "settled"`): return
       `error.code: "ELEMENT_NOT_FOUND"`, `observed.condition_satisfied: false`,
       message `"Condition <condition> not satisfied within timeout; observed <n> match(es)"`
       (including `match.index` note when applicable).
     - If `requireReady === true` and `!tracker.ready` (UI still `loading`,
       `transitioning`, or `unknown`): return `error.code: "TIMEOUT"` because
       absence is not established on unsettled UI.
   - **Device disconnect/missing**: preserve `DEVICE_UNAVAILABLE` on `requireReady: true`
     and standard tool error handling when initial resolution fails on default waits.
2. **`wait_for_ui_change`**: When an in-flight acquisition ends due to budget
   expiry (`ACTION_TIMEOUT`), mark `tracker.deadline()` without calling
   `tracker.unavailable()`, preserving `sample_count` and last valid `readiness.state`.

### 2.4 Tool-definition and documentation guidance

Update `Failure Handling` / `Verification Guidance` in
`src/server/definitions/{input,target,assert}.ts`, regenerate/update
`test/fixtures/contracts/tool-definitions.json`, update `docs/tools/TOOLS.md` and
`docs/CHANGELOG.md`, and sync agent-plugin skills (`npm run sync:agent-plugin`):

- Action `ACTION_TIMEOUT` / `TIMEOUT`: retry the action **only** when
  `retryable === true` (`dispatch_started === false`); when
  `dispatch_started === true` (`delivery_status` is `"delivered"` or `"unknown"`),
  take a fresh observation (`get_ui_tree`, `capture_screenshot`, or bounded wait)
  before deciding whether to act again.
- `expect_element_visible` and `expect_screen` failure/timeout: re-observe or check
  readiness/screen state rather than automatically replaying a delivered action;
  interpret `verification_diagnostic.retryable: true` as permission to retry
  *verification*, not input dispatch.
- Multi-device Android setups: pass explicit `deviceId`; omitting `deviceId` when
  multiple Android devices remain ambiguous fails with `"Multiple matching devices found"`.

### 2.5 Multi-device Android resolution and ADB subprocess reduction (2026-12-06 revision)

1. **Fail fast on ambiguous Android targets**: In `selectDevice`
   (`src/utils/resolve-device.ts`), when `platform === 'android'` and `>1`
   candidates remain after applying `prefer` (`physical` / `emulator`) and
   uniquely-installed `appId` filtering, throw
   `Error("Multiple matching devices found: ...")` with `{ devices }` instead of
   silently preferring a physical phone over emulators or breaking ties by higher
   `osVersion`. When `platform` is omitted in `ToolsObserve.resolveObserve` or
   `readiness-service.ts`, rethrow `"Multiple matching devices found"` rather than
   falling through to iOS discovery. Existing iOS booted-simulator selection is
   unchanged.
2. **Target-scoped Android discovery**: `listAndroidDevices(appId?, targetDeviceId?)`
   still reads all attached serials from `adb devices -l` (so
   `retainConnectedDeviceSnapshots` keeps every connected Android device's
   snapshot history), but when `targetDeviceId` is provided, runs `getprop` and
   `probeInstallation` **only** on `serial === targetDeviceId`.
3. **Resolved metadata reuse, parallel `wm size`, and wait-poll pinning**:
   - `ToolsObserve` handlers wrap adapter calls in `withResolvedDevice(resolved, ...)`,
     and `getObservedAndroidDeviceMetadata` returns `activeDeviceContext()` without
     spawning `getprop` subprocesses when an Android `DeviceInfo` with populated
     `osVersion` or `model` is already bound for that target.
   - `collectGetUITree` starts `wm size` concurrently with Attempt 1 of
     `readAndroidTree`, checking `0x0` resolution before any retry sleep.
   - `wait_for_ui` and `wait_for_ui_change` pin the concrete resolved `DeviceInfo`
     from Poll 1 across subsequent polls via `withResolvedDevice`.

## 3. Platform, subprocesses, and security/privacy

- **Android vs iOS**: Budget enforcement, `device` retention, and wait
  classification apply to shared handlers (`android` and `ios`), while `ACTION_TIMEOUT`
  rethrow fixes target Android ADB helpers (`src/observe/android/`,
  `src/utils/android/`). Check iOS unit compatibility without claiming live iOS
  device verification unless a simulator is booted.
- **Subprocess ownership and concurrency**: `execCmd` kills timed-out `adb`
  children (`SIGTERM`, then `SIGKILL` after `1000 ms`) and awaits close before
  resolving `stderr: 'ACTION_TIMEOUT'`. Sequential polling is preserved; no
  background pollers or overlapping dumps are introduced.
- **Security and privacy**: `device` metadata exposes only connected target
  identifiers (`platform`, `id`, `osVersion`, `model`, `simulator`), already
  returned by `list_devices` and `get_ui_tree`. No new UI text, logs, screenshots,
  or credentials are logged or retained. Device verification runs only on
  disposable `emulator-5554`.

## 4. Affected modules, risks, and open decision

- **Affected modules**:
  - `src/observe/android/ui-tree.ts`, `src/observe/android/fingerprint.ts`,
    `src/utils/android/utils.ts`
  - `src/server/handlers/action-execution.ts`, `src/server/handlers/input.ts`,
    `src/server/handlers/interact.ts`, `src/interact/index.ts`
  - `src/interact/waits/ui-wait.ts`, `src/interact/waits/ui-wait-state.ts`,
    `src/interact/waits/ui-change-wait.ts`, `src/interact/waits/ui-change-state.ts`,
    `src/interact/assertions/visibility-assertion.ts`, `src/observe/readiness-service.ts`
  - `src/server/definitions/{input,target,assert}.ts`,
    `test/fixtures/contracts/tool-definitions.json`, `docs/tools/TOOLS.md`,
    `docs/CHANGELOG.md`, and synced skill files via `scripts/agent-plugin.mjs`
- **Risks**:
  - Callers inspecting `wait_for_ui` `error.code` on zero-observation failures will
    receive `TIMEOUT` instead of `ELEMENT_NOT_FOUND`, and `requireReady: true`
    settled predicate mismatches will receive `ELEMENT_NOT_FOUND` instead of
    `TIMEOUT`.
  - Updating `src/server/definitions/` intentionally updates the parity snapshot
    `test/fixtures/contracts/tool-definitions.json`.
- **Stage 2 confirmation**:
  - Confirmed on 2026-12-05 (`"yes"`): Section 2.3's `wait_for_ui` error-code rule
    (`TIMEOUT` when `valid_samples === 0`, unstabilized single match, or unsettled
    `requireReady: true`; `ELEMENT_NOT_FOUND` when valid observations found the
    predicate unmet on default or settled `requireReady: true` UI).

## 5. Acceptance criteria

1. **Stability across failed reads**: Thrown or returned-error UI reads reset
   consecutive predicate counts in `wait_for_ui` and stability windows in
   `wait_for_ui_change`, and never satisfy `not_exists`.
2. **Bounded wait budgets**: Standalone `wait_for_ui`, `wait_for_ui_change`, and
   `expect_element_visible` calls with `timeout_ms` bound device resolution and
   terminate/await timed-out local `adb` child subprocesses without leaking host
   `adb` processes, while preserving enclosing `run_journey` / `tap_element`
   `ACTION_TIMEOUT` propagation, zero-timeout single-acquisition journey assertions,
   and multi-attempt `retry` budgets.
3. **Clear timeout vs mismatch outcomes**: `wait_for_ui` distinguishes unavailable
   or unsettled/unstabilized observations (`TIMEOUT`) from settled or observed
   predicate mismatches (`ELEMENT_NOT_FOUND`), never pairing `ELEMENT_NOT_FOUND`
   with `observed.condition_satisfied: true`; `wait_for_ui_change` (`requireReady: true`)
   does not record deadline expiry as an `OBSERVATION_FAILED` sample.
4. **Target device retention**: `wait_for_ui`, `wait_for_ui_change`, and
   `expect_element_visible` include resolved `device` identity in both default and
   `requireReady: true` modes.
5. **Action timeout fidelity**: Pre-dispatch `actionTimeoutMs` expiry reports
   `failure_code: "ACTION_TIMEOUT"` (`dispatch_started: false`, `not_delivered`,
   `retryable: true`) rather than `"Device ... not found"`; post-dispatch
   `verificationMode: "full"` timeout preserves `success: true`,
   `delivery_status: "delivered"`, `verification.status: "unavailable"`, and
   `VERIFICATION_UNAVAILABLE` within Spec 035 compact byte limits.
6. **Safe retry guidance and emulator verification**: Tool definitions, docs, and
   synced skills never advise re-dispatching an action when `dispatch_started: true`;
   `npm run verify` passes, and disposable `emulator-5554` verification covers
   delayed arrival, settled mismatch, active-transition timeout with local `adb`
   child termination and clean post-transition recovery (no lingering device-side
   `uiautomator` processes after the transition settles), and pre/post-dispatch
   `full` verification timeouts.
7. **Multi-device safety and explicit-target ADB isolation (2026-12-06 revision)**:
   Omitting `deviceId` when multiple Android candidate devices remain after
   filtering (`prefer` or uniquely-installed `appId`) fails fast with
   `"Multiple matching devices found"` without dispatching to the physical phone;
   passing `deviceId: "emulator-5554"` probes zero `getprop` commands on other
   connected Android devices, preserves multi-device snapshot histories, overlaps
   `wm size` with Attempt 1 of `uiautomator dump`, and pins the resolved target
   across multi-poll waits.
