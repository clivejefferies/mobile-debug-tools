# Plan 040 — Verified long-press gesture across Android and iOS

- **Intent**: [intent.md](intent.md)
- **Spec**: [spec.md](spec.md)
- **Approval**: Maintainer approved `intent.md` and `spec.md` on 2026-12-16

## Affected files and modules

- `src/types.ts` — add `'UNSUPPORTED_PLATFORM'` to `ActionFailureCode`
- `src/contracts/target.ts` — add `longPressControlsSchema` (`elementId` | `selector` + `waitFor` | `x` + `y`, `durationMs` default `800` bounded `[300, 5000]`)
- `src/contracts/condition.ts` — add `'long_press'` to `conditionalTools`
- `src/interact/model.ts` — add `LongPressResponse`, `LongPressCapabilities`, and `longClickable` / `long_clickable` on `UiElement`
- `src/interact/input-service.ts` — add optional `longPress` method to `InputService`
- `src/interact/android.ts` — implement `AndroidInteract.longPress(x, y, durationMs, deviceId, timeoutMs)` using `adb shell input swipe x y x y durationMs`
- `src/interact/ios.ts` — implement `iOSInteract.longPress(x, y, durationMs, deviceId)` using `idb ui tap x y --duration <seconds>` on simulators and returning `UNSUPPORTED_PLATFORM` before dispatch on physical devices (or when `SimulatorKit.framework` is unavailable)
- `src/interact/targeting/element-helpers.ts` & `src/interact/targeting/tap-target.ts` — support `longClickable` / long-press actionability in target resolution
- `src/interact/long-press.ts` — new module owning `executeLongPressAction` orchestration (keeps `ToolsInteract` under the 300-line class limit)
- `src/interact/index.ts` — expose `ToolsInteract.longPressHandler`
- `src/server/definitions/input.ts` — register `long_press` tool definition
- `src/server/handlers/input.ts` — implement `executeLongPress` and `handleLongPress`
- `src/server/handlers/action-execution.ts` — add `long_press` default budget `Math.max(5000, durationMs + 3000)`
- `src/server/handlers/compact-interaction.ts` — add `'long_press'` to `compactInteractionTools`
- `src/server/handlers/tool-handlers.ts` — register `long_press` in `toolHandlers`, `guarded`, `addTiming`, and `resolveGuardDevice`
- `test/fixtures/readiness-app/` (`MainActivity.java`, `main.m`) — add a deterministic long-press target (`Hold me` -> `Context Action` / `Context Menu Open`)
- `test/unit/interact/long-press.test.ts` & `test/unit/server/long-press.test.ts` — unit tests for contracts, adapters, targeting, guards, timeouts, compact mode, and capability reporting
- `test/device/automated/interact/long-press.test.ts` — automated device smoke test for Android and iOS simulator
- `docs/tools/interact.md`, `docs/CHANGELOG.md` — document `long_press`

## Implementation checklist

1. [x] Add `LongPressResponse`, `LongPressCapabilities`, `'UNSUPPORTED_PLATFORM'`, and `longPressControlsSchema`.
2. [x] Implement `AndroidInteract.longPress`, `iOSInteract.longPress`, and `executeLongPressAction` in `src/interact/long-press.ts` + `ToolsInteract.longPressHandler`.
3. [x] Register `long_press` in `src/server/definitions/input.ts`, `src/server/handlers/input.ts`, `tool-handlers.ts`, `action-execution.ts`, `compact-interaction.ts`, and `src/contracts/condition.ts`.
4. [x] Add unit tests (`test/unit/interact/long-press.test.ts`, `test/unit/server/long-press.test.ts`) and run `npm run verify`.
5. [x] Add long-press fixture UI to `test/fixtures/readiness-app/` and run device verification (`test/device/automated/interact/long-press.test.ts`).
6. [x] Update `docs/tools/interact.md`, `docs/CHANGELOG.md`, and record actual results in this plan.

## Acceptance criteria verification map

| Criterion | Check | Type |
| --- | --- | --- |
| 1. `elementId` / `selector` / `(x, y)` + `durationMs` (`800`, `[300, 5000]`) | `test/unit/server/long-press.test.ts` | Unit |
| 2. Invalid args, stale handle, non-actionable, paused debugger, `expectedState` fail with `dispatch_started: false` | `test/unit/interact/long-press.test.ts`, `test/unit/server/long-press.test.ts` | Unit |
| 3. Timeout/interruption kills subprocess and sets `ACTION_TIMEOUT` + `retryable` | `test/unit/interact/long-press.test.ts` | Unit |
| 4. Android `adb` swipe-hold, iOS simulator `idb` duration tap, iOS physical `UNSUPPORTED_PLATFORM` | `test/unit/interact/long-press.test.ts` | Unit |
| 5. Existing `tap`, `tap_element`, `swipe` preserved | `npm run verify` | Unit + Lint + Build |
| 6. Compact mode & capability reporting | `test/unit/server/long-press.test.ts` | Unit |
| 7. Real Android & iOS simulator semantic hold outcome via `expect_element_visible` / `expect_state` | `test/device/automated/interact/long-press.test.ts` | Device |

## Verification commands

- `npm run verify`
- `npx tsx test/device/automated/interact/long-press.test.ts`

## Results

- **Unit & repository verification (`npm run verify`)**: PASS (lint, `check:quality`, `check:architecture`, `tsc`, all unit tests including `interact/long-press.test.ts` and `server/long-press.test.ts`, and `check:agent-plugin`).
- **Android device verification (`emulator-5554`, `sdk_gphone16k_arm64`, OS 17)**: **PASS**. `test/device/automated/interact/long-press.test.ts` installed `tools.mobiledebug.readinessfixture`, resolved `"Hold me"` via `wait_for_ui`, dispatched `long_press` (`durationMs: 800`, `capabilities.supported: true`, `lifecycle_state: "pending_verification"`), and verified `"Context Action"` and `"Context Menu Open"` became visible via `expect_element_visible`.
- **iOS simulator verification (`F9243BAF-62A8-4990-8A99-17F527F56FDA`, `iPhone 17 Pro`, iOS 26.4)**: **BLOCKED** at native `idb` HID dispatch. `install_app`, `start_app`, `wait_for_ui`, `get_ui_tree`, `get_screen_fingerprint`, and target resolution all succeeded, and `idb ui tap --help` confirms `--duration` is supported, but `idb ui tap --duration` (as well as regular `idb ui tap`) fails on this Xcode 26 host because `FBControlCore` attempts to load `/Applications/Xcode.app/Contents/Developer/Library/PrivateFrameworks/SimulatorKit.framework` whereas `SimulatorKit.framework` resides at `/Applications/Xcode.app/Contents/SharedFrameworks/SimulatorKit.framework`. `iOSInteract.longPress` classifies this failure as `UNSUPPORTED_PLATFORM` (`retryable: false`).
