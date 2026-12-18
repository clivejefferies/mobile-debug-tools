# Spec 041 — Benchmark and harden adjustable-control precision

- **Intent**: [intent.md](./intent.md) (approved by maintainer on 2026-12-17)
- **Source**: [clivejefferies/mobile-debug-tools#88](https://github.com/clivejefferies/mobile-debug-tools/issues/88)
- **Status**: Approved by maintainer on 2026-12-17 ("yes") — implementation and verification authorized.

## 1. Stage 2 Investigation & Measured Baseline

### Device & environment
- **Android**: `emulator-5554` (`sdk_gphone16k_arm64`, API 37), server build `dist/server.js` (`0.39.1`), fixture `dev.mobiledebugmcp.debugfixture` (`SeekBar` `0..100`, `Fixture level`).
- **iOS**: `iPhone 17 Pro` simulator (`F9243BAF-62A8-4990-8A99-17F527F56FDA`, iOS 26.4) is booted and `idb list-targets` responds (~6s), but `test/fixtures/ios-debugger-app/Main.swift` has no `UISlider` control. iOS device benchmarking is therefore unrun at Stage 2; unit tests cover shared geometry/convergence logic.

### Measured baseline (`tolerance: 1`, `maxAttempts: 5`)
| Target | Attempts | Mode | Read-Back | Converged | Latency (ms) | Observed Failure |
|---:|---:|---|---:|---|---:|---|
| 75 | 2 | gesture | 75 | PASS | 21,878 | Tap `x=912` -> `73`; swipe `887->912` -> `75` |
| 10 | 5 | coordinate | 15 | FAIL | 42,379 | Tap `x=227` -> `15`; retries 2–5 repeated exact `x=227` |
| 95 | 5 | coordinate | 91 | FAIL | 39,789 | Tap `x=1132` -> `92`; retries 2–5 repeated exact `x=1132` |
| 0 | 5 | coordinate | 6 | FAIL | 38,016 | Tap `x=119` -> `6`; retries 2–5 repeated exact `x=119` |
| 100 | 5 | coordinate | 95 | FAIL | 39,261 | Tap `x=1176` -> `95`; retries 2–5 repeated exact `x=1176` |

**Baseline pass rate**: 1/5 (20%) at `tolerance = 1`.

### Reproduced root causes
1. **Open-loop retries**: `adjustment-gestures.ts` recomputes the identical `_buildConservativeControlPoint` target pixel (`x=227`, `1132`, `119`, `1176`) on retries 2–5 without using prior `(ratio, observed_value)` samples or error `targetValue - observedValue` to adjust the target point.
2. **Oversized 8% track inset & endpoint bias**: `_buildControlPoint` (`control-geometry.ts`) uses `insetX = Math.max(8, Math.floor(width * 0.08))`, which on a `1280px` wide `SeekBar` insets `102px` per side (over 2x Android's ~48px thumb padding). Combined with `_buildConservativeControlPoint`'s `edgeBias`, `ratio=0` maps to `x=119` (`6%`) and `ratio=1` maps to `x=1176` (`95%`), making `0..5` and `96..100` physically unreachable.
3. **Stale cache after gesture retry**: `adjustment.ts` calls `cacheObservation` after an unconverged `gestureAdjustment`, skipping `resolveControl` on the next iteration instead of re-resolving fresh bounds/state/actionability from the UI tree.

## 2. Required Behaviour & Acceptance Criteria

1. **Closed-loop coordinate/gesture correction**:
   - Record `(ratio, observedValue)` samples across executed coordinate/gesture attempts in `AdjustmentState`.
   - On retry (`attempts >= 1`) when `observedValue` is available and off-target:
     - With 2+ distinct `(ratio, value)` samples spanning non-zero value delta, estimate the next ratio via clamped secant interpolation toward `targetValue`.
     - With 1 sample (or degenerate delta), apply a clamped proportional correction `lastRatio + (targetValue - observedValue) / range` (with a small overshoot guard if a step made no progress).
   - Attempt 1 continues to use `_buildConservativeControlPoint` so existing initial-targeting semantics and quantized-step centering remain intact.
2. **Reachable track endpoints & bounded inset**:
   - Cap `_buildControlPoint` inset on wide controls (e.g., `Math.max(8, Math.min(24, Math.floor(length * 0.08)))` along the primary axis) so `min`/`max` targets are reachable on wide screens while preserving `inset = 16` on `200px` controls.
   - When `targetValue === min` or `targetValue === max` on continuous/high-range controls (or when closed-loop correction drives `ratio` to `0` or `1`), allow targeting the track endpoints without positive inward `edgeBias` blocking `0` or `100`.
3. **Fresh target resolution**:
   - Clear `s.cached = null` after every executed attempt (both `coordinateAdjustment` and `gestureAdjustment`) so each subsequent iteration calls `resolveControl` on a fresh UI tree, detecting stale references, non-actionable/disabled states, and changed `value_range` or bounds.
4. **Bounded attempts, deadlines, & honest unsupported outcomes**:
   - Preserve `maxAttempts` (default 5), `tolerance` defaults, and existing `CONTROL_CONVERGENCE_FAILED`, `STALE_REFERENCE`, and `ELEMENT_NOT_INTERACTABLE` failure codes.
   - Do not widen `tolerance` or weaken assertions.
5. **Acceptance criteria**:
   - **AC1**: On the same Android `emulator-5554` `SeekBar` baseline (`[75, 10, 95, 0, 100]`, `tolerance: 1`, `maxAttempts: 5`), convergence improves from 1/5 (20%) to 5/5 (100%) with fewer or equal attempts per target.
   - **AC2**: Unit tests establish repeatable baselines and convergence for continuous, quantized/snapped, vertical, and custom-control cases.
   - **AC3**: Unit tests verify stale/non-actionable controls, changed `value_range` mid-adjustment, and boundary values (`min`, `max`).
   - **AC4**: Existing `npm run verify` and `npm run test:device` (with `MCP_INTERACTION_DEVICE=emulator-5554`) pass.

## 3. Scope, Contracts & Compatibility

- **MCP tool contract**: No changes to `adjust_control` name, `inputSchema`, or response/error shapes (`src/server/definitions/target.ts`). Fully backward-compatible.
- **Exclusions**: No new adjustable-control MCP tool; no iOS `UISlider` fixture addition unless requested; no changes to `setAdjustableValue` / `adjustAccessibleValue` runtime bridges.
- **Platform differences**: Android and iOS share `src/interact/adjustment/` geometry and closed-loop logic. Android is verified on `emulator-5554`; iOS device parity remains unverified without an iOS slider fixture and will be reported separately.
- **Device/process targeting, cleanup, security & privacy**: Uses existing `adb` / `idb` adapters and `debugger-app` fixture (uninstalled in `finally`). No new subprocesses, credentials, or sensitive data paths introduced.

## 4. Affected Modules & Risks

- **Affected modules**: `src/interact/adjustment/adjustment.ts`, `adjustment-context.ts`, `adjustment-gestures.ts`, `control-geometry.ts`, `test/unit/interact/adjust_control.test.ts`, and a new/extended device benchmark check.
- **Risks**: Over-aggressive closed-loop gain could oscillate on quantized controls; mitigated by clamping secant/proportional steps to `[0, 1]` and falling back to damped bisection if oscillation is detected.
