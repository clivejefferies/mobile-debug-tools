# Plan 041 — Benchmark and harden adjustable-control precision

- **Intent**: [intent.md](./intent.md) (approved 2026-12-17)
- **Spec**: [spec.md](./spec.md) (approved 2026-12-17)

## Affected files
- `src/interact/adjustment/adjustment-context.ts` — add `samples: Array<{ ratio: number; value: number }>` to `AdjustmentState` for closed-loop correction.
- `src/interact/adjustment/control-geometry.ts` — cap wide-control inset (`Math.max(8, Math.min(24, Math.floor(length * 0.08)))`), allow `min`/`max` targets to reach `[0, 1]` without inward `edgeBias` blocking endpoints, and add a pure closed-loop ratio estimator (`_nextControlRatio`).
- `src/interact/adjustment/adjustment-gestures.ts` — compute target ratio via `_nextControlRatio` from `s.samples` on retries, record `(ratio, observedValue)` after each tap/swipe, and clear `s.cached = null` after gesture attempts.
- `src/interact/adjustment/adjustment.ts` — avoid caching stale element state across executed attempts (`s.cached = null`).
- `test/unit/interact/adjust_control.test.ts` — add unit baselines and regression tests for closed-loop convergence, continuous/quantized/vertical/custom controls, endpoint reachability, stale/non-actionable controls, and mid-adjustment `value_range` changes.

## Implementation checklist
1. [x] Add `samples` tracking to `AdjustmentState` (`adjustment-context.ts`).
2. [x] Update `_buildControlPoint`, `_buildConservativeControlPoint`, and add `_nextControlRatio` (`control-geometry.ts`).
3. [x] Wire closed-loop sampling and ratio updates into `coordinateAdjustment` and `gestureAdjustment` (`adjustment-gestures.ts`) and ensure fresh `resolveControl` on retries (`adjustment.ts`).
4. [x] Add unit tests in `test/unit/interact/adjust_control.test.ts` covering AC2 and AC3.
5. [x] Run `npm run verify`, `MCP_INTERACTION_DEVICE=emulator-5554 npm run test:device`, and re-run the `emulator-5554` precision benchmark (`[75, 10, 95, 0, 100]`, `tolerance: 1`, `maxAttempts: 5`) to verify AC1 and AC4.

## Acceptance criteria & verification mapping
| AC | Check | Command / Evidence | Status |
|---|---|---|---|
| AC1 | Android `emulator-5554` `SeekBar` `[75, 10, 95, 0, 100]`, `tol=1`, `max=5` | `benchmark_android_seekbar.ts` (before: 1/5 = 20%; after: 5/5 = 100%) | Pass |
| AC2 | Continuous, quantized, vertical, custom-control unit baselines | `npm run test:unit` (`adjust_control.test.ts`) | Pass |
| AC3 | Stale/non-actionable, changed `value_range`, boundary `min`/`max` | `npm run test:unit` (`adjust_control.test.ts`) | Pass |
| AC4 | Repo lint, build, unit tests, plugin check, device smoke | `npm run verify` & `MCP_INTERACTION_DEVICE=emulator-5554 npx tsx test/device/automated/interact/interaction.android.test.ts` | Pass |

## Verification results
- **`npm run verify`**: PASS (`eslint`, `code-quality.mjs`, `check-architecture.mjs`, `tsc`, full `test:unit`, and `check:agent-plugin`).
- **`MCP_INTERACTION_DEVICE=emulator-5554 npx tsx test/device/automated/interact/interaction.android.test.ts`**: PASS on `emulator-5554` (API 37); owned fixture uninstalled in `finally`.
- **Android `emulator-5554` precision benchmark (`SeekBar` `0..100`, `tolerance: 1`, `maxAttempts: 5`)**:
  - `75`: 2 attempts (21.9s, `75`) -> **1 attempt** (18.0s, `76`)
  - `10`: 5 attempts FAIL (42.4s, stuck at `15`) -> **1 attempt** (17.9s, `10`)
  - `95`: 5 attempts FAIL (39.8s, stuck at `91`) -> **3 attempts** (27.8s, `96`, secant convergence)
  - `0`: 5 attempts FAIL (38.0s, stuck at `6`) -> **1 attempt** (18.0s, `0`)
  - `100`: 5 attempts FAIL (39.3s, stuck at `95`) -> **1 attempt** (17.9s, `100`)
- **iOS coverage**: `idb` probe timeout increased (`5000 ms` -> `12000 ms` in `src/utils/ios/utils.ts` and `src/utils/cli/idb/idb-helper.ts`) and normalized `Slider` `value_range: { min: 0, max: 100 }` added (`src/observe/ios/ui-elements.ts`). On `iPhone 17 Pro` (`iOS 26.4`), `wait_for_ui`, `get_ui_tree`, and `adjust_control` target/range resolution succeeded on a temporary `UISlider` fixture (`dev.mobiledebug.iossliderfixture`), while HID `tap`/`swipe` execution is **blocked** on this host by `fb-idb` / `FBControlCore` failing to load missing `SimulatorKit.framework`. Shared geometry and closed-loop logic are covered by unit tests.
