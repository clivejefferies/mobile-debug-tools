# Plan 039 — Element targeting and state resolution accuracy

- **Intent**: [intent.md](intent.md)
- **Spec**: [spec.md](spec.md) (approved 2026-12-14)
- **Issue**: [clivejefferies/mobile-debug-tools#118](https://github.com/clivejefferies/mobile-debug-tools/issues/118)

## Affected Files
- `src/interact/targeting/element-helpers.ts` — shared `_isTapTargetActionable()` helper, `_resolveActionableAncestor()` using tap-actionability, and `_findBestStateMatch()` for wrapper-vs-control ranking.
- `src/interact/targeting/candidate-ancestor.ts` — update `ancestor()`, `containing()`, and `preferActionable()` to require `_isTapTargetActionable()` instead of `enabled`/`focusable`.
- `src/interact/waits/ui-wait-condition.ts` — update `clickTarget()` and `evaluateCondition()` (`clickable`) to climb past non-clickable `focusable`/`enabled: false` labels and require tap-actionability.
- `src/interact/assertions/state-assertion.ts` — use `_findBestStateMatch()` in `matchState()` and record `matched_count` / selection reason in the `resolve` trace step.
- `test/unit/interact/element_targeting_and_state.test.ts` — regression unit tests for AC-1, AC-2, AC-3, and AC-4.

## Checklist
- [x] Add `_isTapTargetActionable()` and `_findBestStateMatch()` in `src/interact/targeting/element-helpers.ts` and update `hasActionableTrait()`.
- [x] Update `src/interact/targeting/candidate-ancestor.ts` (`ancestor`, `containing`, `preferActionable`).
- [x] Update `src/interact/waits/ui-wait-condition.ts` (`clickTarget`, `evaluateCondition`).
- [x] Update `src/interact/assertions/state-assertion.ts` (`matchState`, `sample` trace metadata).
- [x] Add unit tests in `test/unit/interact/element_targeting_and_state.test.ts`.
- [x] Run `npm run verify` (lint, TypeScript build, unit tests, agent-plugin consistency).

## Verification Results
- `npx tsx test/unit/server/selector_tap_target.test.ts && npx tsx test/unit/interact/element_targeting_and_state.test.ts` — **PASS**
- Live `emulator-5554` (`sdk_gphone16k_arm64`, Android 17 Settings) check (`find_element`, `tap_element`, `wait_for_ui`, `expect_state`, `press_back`) — **PASS** (`find_element` promoted `"Network & internet"` `TextView` to `LinearLayout` parent `[640, 813]`, `tap_element` navigated to `SubSettings`, `expect_state` observed `enabled: true`, `press_back` restored Settings).
- `npm run verify` — **PASS** (`eslint`, `check:quality`, `check:architecture`, `tsc`, full `test:unit`, and `check:agent-plugin` all exited 0 after the final edit).
