# Spec 040 — Verified long-press gesture across Android and iOS

- **Intent**: [intent.md](intent.md)
- **Source**: [clivejefferies/mobile-debug-tools#86](https://github.com/clivejefferies/mobile-debug-tools/issues/86)
- **Date**: 2026-12-16
- **Status**: Approved by maintainer on 2026-12-16 (`ok`)

## 1. Overview and tool surface

Add a unified `long_press` MCP tool in `src/server/definitions/input.ts` and `src/server/handlers/input.ts`. Existing `tap`, `tap_element`, and `swipe` tools remain unchanged.

### Input schema (`long_press`)

Exactly one target must be provided (`oneOf`):
- `elementId`: `string` — previously resolved element handle from `wait_for_ui`
- `selector`: `{ text?, resource_id?, accessibility_id?, contains? }` with optional `waitFor` (`condition`: `'exists' | 'visible' | 'clickable'`, `timeoutMs`: `100..10000`, `pollIntervalMs`: `50..1000`, `match`: `{ index? }`)
- `x`, `y`: `number` (finite, `>= 0`) — coordinate fallback

Optional parameters:
- `durationMs`: integer, default `800`, min `300`, max `5000`. Out-of-range or non-finite values fail with `INVALID_ARGUMENT` before dispatch.
- `platform`: `'android' | 'ios'` (defaults to `'android'` when omitted, matching `tap` / `tap_element`, or inferred from `elementId` when present).
- `deviceId`: `string`
- `verificationMode`: `'none' | 'light' | 'full'` (default `'full'`)
- `responseMode`: `'compact' | 'debug'` (default `'debug'`)
- `actionTimeoutMs`: `number` (`100..30000`)
- `verificationTimeoutMs`: `number` (`100..60000`)
- `expectedState`: conditional-action precondition (`snapshotSessionId`, `snapshotRevision`, `timeoutMs`)

### Response & error shape

Returns the standard `ActionExecutionResult` envelope (`action_id`, `timestamp`, `action_type: 'long_press'`, `lifecycle_state`, `source_module`, `target`, `success`, `failure_code`, `retryable`, `dispatch_started`, `delivery_status`, `ui_fingerprint_before`, `ui_fingerprint_after`, `device_readiness`, `timing`) plus:
- `duration_ms`: `number` (requested hold duration)
- `capabilities`: `{ supported: boolean, platform: 'android' | 'ios', target_kind: 'emulator' | 'simulator' | 'physical', reason?: string }`

When `responseMode: 'compact'`, `compactInteractionTools` formats the response within the standard compact byte budget.

## 2. Target resolution and actionability

- **Coordinate mode (`x`, `y`)**: Dispatches directly at `(x, y)` without UI-tree resolution.
- **Handle / selector mode (`elementId` or `selector`)**:
  - `selector` resolves via `waitForUIHandler` (using `resolveTapTarget: true` and `singleAttempt: !waitFor`, `rejectAmbiguous: !waitFor`) to obtain an `elementId` and fresh `UiTree`.
  - `resolveLongPress` (or shared `resolveTap` parameterized for long-press) validates:
    - Element still exists at the resolved handle (`STALE_REFERENCE` if missing or `stable_id` changed).
    - Element is visible, enabled (`enabled !== false`), and has valid non-empty bounds (`ELEMENT_NOT_INTERACTABLE` otherwise).
    - Actionability: accepts `clickable`, `longClickable` (if present on Android nodes), or iOS semantic tap/long-press actionability.
  - Computes center point `(Math.floor((l + r) / 2), Math.floor((t + b) / 2))`.

## 3. Platform feasibility, dispatch, and capability reporting

| Platform / Target | Mechanism | Support | Failure on unsupported / missing tool |
| --- | --- | --- | --- |
| Android emulator | `adb shell input swipe x y x y <durationMs>` | Supported | `UNKNOWN` / `ACTION_TIMEOUT` on `adb` error |
| Android physical device | `adb shell input swipe x y x y <durationMs>` | Supported | `UNKNOWN` / `ACTION_TIMEOUT` on `adb` error |
| iOS simulator | `idb ui tap <x> <y> --duration <durationMs / 1000>` | Supported (requires `idb`) | `UNSUPPORTED_PLATFORM` / tool-unavailable error if `idb` missing |
| iOS physical device | Not supported (`idb ui tap --duration` is simulator-only) | Unsupported | Fails before dispatch (`dispatch_started: false`, `failure_code: 'UNSUPPORTED_PLATFORM'`, `retryable: false`) |

`capabilities` is populated from resolved `DeviceInfo` (`device.simulator` and `device.platform`).

## 4. Runtime integration, timeouts, and safety

- **Debugger pause guard**: `long_press` is registered in `guarded` and `addTiming` in `src/server/handlers/tool-handlers.ts`. Active paused Android JDI or iOS LLDB sessions reject `long_press` before dispatch with `DEBUGGER_PAUSED` (`dispatch_started: false`).
- **Conditional input**: `validateExpectedState` and `beforeInputDispatch(platform, deviceId)` run before `markDispatchStarted()`. Precondition mismatches fail with `PRECONDITION_FAILED` / `PRECONDITION_UNAVAILABLE` (`dispatch_started: false`).
- **Deadlines & cancellation**: Default action budget for `long_press` is `Math.max(5000, durationMs + 3000)` unless `actionTimeoutMs` is explicitly provided. Both `execAdb` and `spawn(getIdbCmd(), ...)` receive the remaining budget timeout and kill the subprocess on expiry/interruption, setting `ACTION_TIMEOUT` and `retryable: !dispatchStarted`.
- **Verification**: `long_press` captures `ui_fingerprint_before` / `ui_fingerprint_after` (in `full` mode) or `state_delta` (in `light` mode) and reports `lifecycle_state: 'pending_verification'` (not semantic outcome success). Semantic hold outcomes (such as opening a context menu or updating hold state) are verified using existing `expect_element_visible`, `expect_state`, or `wait_for_ui_change` assertions.
- **Security & privacy**: Input coordinates, selectors, and durations are non-secret; no credentials or raw screenshot binaries are logged or returned by `long_press`. Long-press is a UI input action guarded by `expectedState` and debugger pause checks to prevent unintended state mutation on stale screens or paused processes.

## 5. Acceptance criteria

1. `long_press` accepts `elementId`, `selector` (+ optional `waitFor`), or `(x, y)` coordinates, with `durationMs` defaulting to `800` and bounded to `[300, 5000]`.
2. Invalid arguments, stale `elementId`s, disabled/invisible/non-actionable elements, debugger-paused devices, and failed `expectedState` preconditions fail cleanly with `dispatch_started: false` and the appropriate `failure_code`.
3. Interrupted/timed-out gestures kill the underlying `adb`/`idb` subprocess cleanly and report `ACTION_TIMEOUT` with accurate `retryable` state.
4. Android (emulator/device) dispatches `adb shell input swipe x y x y durationMs`; iOS simulator dispatches `idb ui tap x y --duration <sec>`; iOS physical devices fail before dispatch with `UNSUPPORTED_PLATFORM` and explicit capability reporting.
5. Existing `tap`, `tap_element`, and `swipe` behaviours and contracts are preserved.
6. Unit tests cover schema validation, target resolution, stale/non-actionable targets, timeout/cleanup, debugger pause guard, conditional input, iOS physical-device rejection, and compact mode.
7. Device verification on both Android and iOS simulator confirms a real fixture long-press context menu / hold outcome verified via fresh UI evidence (`expect_element_visible` / `expect_state`), and `docs/tools/TOOLS.md`, `README.md`, and `docs/CHANGELOG.md` are updated.

## 6. Affected modules and risks

- **Affected modules**: `src/types.ts`, `src/contracts/` (if shared long-press schema/bounds added), `src/interact/input-service.ts`, `src/interact/android.ts`, `src/interact/ios.ts`, `src/interact/long-press.ts` (new helper to keep `ToolsInteract` within 300-line limit), `src/interact/index.ts`, `src/interact/targeting/`, `src/server/definitions/input.ts`, `src/server/handlers/input.ts`, `src/server/handlers/tool-handlers.ts`, `src/server/handlers/action-execution.ts`, `src/server/handlers/compact-interaction.ts`, `test/fixtures/readiness-app/` (or dedicated fixture view), `test/unit/`, `test/device/automated/`, `docs/`.
- **Risks & assumptions**:
  - Assumes `idb ui tap --duration <seconds>` is supported by the installed `idb` version on iOS simulators (will verify during implementation; if `idb` requires a different flag or subcommand, update `iOSInteract.longPress` accordingly).
  - `ActionFailureCode` in `src/types.ts` may need `'UNSUPPORTED_PLATFORM'` (or reuse an existing code if preferred; adding `'UNSUPPORTED_PLATFORM'` is clean and explicit).

## 7. Approval status

- Pending maintainer approval of this specification before creating `plan.md` and starting implementation.
