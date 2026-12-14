# Spec 039 — Element targeting and state resolution accuracy

- **Intent**: [intent.md](intent.md)
- **Issue**: [clivejefferies/mobile-debug-tools#118](https://github.com/clivejefferies/mobile-debug-tools/issues/118)
- **Status**: Approved on 2026-12-14 (`ok` from maintainer)

## Overview & Acceptance Criteria

This specification addresses two targeting defects in `mobile-debug-mcp` where accessibility-tree resolution selects a text label or outer layout wrapper instead of the intended interactive control.

### AC-1: `find_element` climbs past non-clickable wrappers to the tappable parent
- In `src/interact/targeting/candidate-ancestor.ts`:
  - `ancestor()` must only stop and return an ancestor if that ancestor is tap-actionable (`el.clickable === true` or semantic tap actionability: `el.semantic?.is_clickable === true` or `el.semantic?.supported_actions` includes `'tap'`). It must **not** stop merely because `el.enabled === true` or `el.focusable === true`.
  - `containing()` must likewise filter candidates to tap-actionable elements (`el.clickable === true` or semantic tap actionability), not `el.focusable === true` alone.
  - `preferActionable()` only climbs when `best.el` is not already tap-actionable; if no tap-actionable ancestor or containing element exists, it falls back to `nearbyControl()` as before.

### AC-2: `tap_element` and `wait_for_ui(condition='clickable')` resolve labels to clickable parents
- In `src/interact/targeting/element-helpers.ts`:
  - `hasActionableTrait(el)` used by `_resolveActionableAncestor()` must check tap-actionability (`el.clickable === true` or semantic tap actionability / adjustable control), not `el.focusable` alone.
- In `src/interact/waits/ui-wait-condition.ts` and `src/interact/waits/ui-wait.ts`:
  - `clickTarget()` preserves the existing guard against bypassing explicitly hidden (`visible: false`) or disabled (`enabled: false`) labels through an enabled parent, and otherwise climbs past non-clickable `focusable` labels via `_resolveActionableAncestor(elements, chosen)`.
  - `evaluateCondition()` for `condition === 'clickable'` must require `element.el.clickable`, `element.el._interactable`, or semantic tap actionability (not `focusable` alone).
  - When `resolveTapTarget` is `true`, `collapseMatchedAncestors()` collapses any matched descendant whose resolved actionable ancestor is also in `matches` before checking `rejectAmbiguous`, avoiding false `AMBIGUOUS_TARGET` when a clickable parent and its child label share a selector while preserving `AMBIGUOUS_TARGET` for distinct buttons or sibling labels.

### AC-3: `expect_state` prefers interactive controls over outer wrappers
- In `src/interact/assertions/state-assertion.ts`:
  - When `expect_state` resolves a `selector` in `matchState()`, collect all matching elements in the UI tree.
  - If 0 or 1 elements match, behavior is unchanged.
  - If multiple elements match, rank candidates to prefer interactive controls over outer containers/wrappers:
    1. Non-container elements (`!el.semantic?.is_container`) over containers (`el.semantic?.is_container === true`).
    2. Interactive/control elements (`el.clickable === true`, `el.semantic?.is_clickable === true`, `el.semantic?.adjustable === true`, or `el.role` in `['button', 'switch', 'checkbox', 'radio', 'slider', 'stepper', 'dropdown', 'segmented_control', 'text_field']`) over passive nodes.
    3. Elements that have the requested `property` present in `el.state` over elements where it is missing.
    4. Smaller bounding-box area (so an inner control beats an outer wrapper sharing the same label/ID), breaking ties by tree order.
  - Record `matched_count` and the selection reason (e.g. `'control_preferred_over_wrapper'` when a later element beats an earlier wrapper, or `'first_match'`) in the `resolve` trace step metadata.
- In `src/interact/assertions/state-assertion-context.ts` and `src/interact/assertions/state-assertion.ts`:
  - Default `stabilization_window_ms` to `5000` (so 2 Android `uiautomator` observations fit within the default window), and preserve `observed_state` (`s.value`/`s.raw`) with `failure_code: 'UNKNOWN'` and `reason: 'state did not stabilize within window'` (instead of `ELEMENT_NOT_FOUND` with `null`) if an element resolved and matched on sample 1 but did not stabilize before the deadline.

### AC-4: Compatibility, failure, and timeout behavior
- No MCP tool names, input schemas, or required response fields change.
- Failure codes (`ELEMENT_NOT_FOUND`, `ELEMENT_NOT_INTERACTABLE`, `STALE_REFERENCE`, `AMBIGUOUS_TARGET`), timeouts, and retry loops remain unchanged.
- If no tap-actionable ancestor exists for a non-clickable label, `tap_element` continues to fail with `ELEMENT_NOT_INTERACTABLE`.

## Platform Differences (Android vs. iOS)
- **Android**: `traverseNode` (`src/utils/android/ui-tree.ts`) sets `clickable` from `@_clickable` and `enabled` from `@_enabled`. Layout wrappers (`LinearLayout`, `FrameLayout`, `ViewGroup`) routinely have `enabled: true, clickable: false`.
- **iOS**: `src/observe/ios/ui-elements.ts` sets `clickable` and `semantic.is_clickable` from `UIAccessibilityTraitButton` / `Button` / `Cell`, and `state.enabled` from accessibility traits (top-level `el.enabled` is `true`). Preserving semantic tap actionability in `hasActionableTrait` and `ancestor()` keeps iOS tap resolution working.

## Affected Modules & Risks
- **Modules**:
  - `src/interact/targeting/candidate-ancestor.ts`
  - `src/interact/targeting/element-helpers.ts`
  - `src/interact/waits/ui-wait-condition.ts`
  - `src/interact/assertions/state-assertion.ts`
- **Risks**: A caller or fixture relying on `focusable: true, clickable: false` as a tap target without semantic actions would no longer treat it as clickable. Verified against `npm run verify` unit tests.
- **Security & Privacy**: No changes to arguments, logs, screenshots, UI tree storage, or device permissions.
- **Device availability note**: `adb devices` inside the sandboxed shell could not bind port 5037 (`Address already in use`); unit tests will provide deterministic regression coverage, and device smoke checks can be run outside the sandbox if an emulator/device is attached.

## Approval
- **Status**: Pending maintainer approval.
