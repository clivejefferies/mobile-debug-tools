# Intent 040 — Verified long-press gesture across Android and iOS

- **Source**: [clivejefferies/mobile-debug-tools#86](https://github.com/clivejefferies/mobile-debug-tools/issues/86) (originally from `docs/ROADMAP.md`, Long Press Gesture; priority 8 of 13)
- **Originator**: Repository maintainer (`clivejefferies` / Clive Jefferies) via GitHub issue `#86`
- **Date**: 2026-12-16
- **Status**: Approved by maintainer on 2026-12-16 (delegated tool-surface and duration choices to agent; confirmed explicit capability reporting / unsupported-path errors for unsupported iOS paths; requested testing on both Android and iOS)

## Problem

Current MCP tool registration (`src/server/`) and platform interaction adapters (`src/interact/android.ts`, `src/interact/ios.ts`) expose `tap`, `tap_element`, and `swipe`, but no dedicated long-press gesture. Agents need a consistent, bounded long-press gesture that uses existing targeting, evidence, and action conventions, with platform feasibility designed before promising parity.

## Desired outcome and observable success criteria

Across all MCP clients on Android (emulators and physical devices) and iOS (simulators, and physical devices where platform tooling supports it):

1. **Targeting, duration, and capability reporting**: Define stable target selection, default and bounded hold duration, coordinate fallback, and explicit platform capability reporting.
2. **Runtime & safety integration**: Integrate action envelopes, deadlines/cancellation, conditional-input protections where applicable, and debugger pause guards.
3. **Verified outcome**: Verify a fixture context menu or other semantic hold outcome with fresh UI evidence on each supported platform, rather than treating raw input dispatch as success.
4. **Unsupported paths & compatibility**: Report unsupported physical-device/simulator paths separately and clearly; preserve all existing gestures (`tap`, `tap_element`, `swipe`, etc.).
5. **Edge cases & verification**: Cover invalid, stale, or non-actionable targets, interrupted gestures, and cleanup. Document verification using existing assertions unless a new assertion is justified.

## Constraints, exclusions, and open questions

- **Constraints**: Reuse existing targeting (`src/interact/targeting/`), evidence (`src/observe/evidence.ts`), operation-budget, and action-envelope patterns; preserve existing tool contracts and gestures.
- **Exclusions**: Do not promise iOS physical-device or simulator parity before verifying `idb` / platform feasibility; do not introduce new assertion tools unless existing assertions are insufficient.
- **Open questions for Stage 1 approval**:
  1. **Tool surface**: Should this be a new dedicated tool (e.g., `long_press` accepting selector or coordinates, or separate `long_press` / `long_press_element` tools matching `tap` / `tap_element`), or an optional duration parameter on existing tap tools?
  2. **Duration defaults and bounds**: What default hold duration (e.g., 600 ms or 800 ms) and min/max bounds are preferred?
  3. **iOS / unsupported path expectation**: If `idb` supports long press on iOS simulators (e.g., `idb ui tap --duration`) but not physical devices (or vice versa), is explicit capability reporting and a clear unsupported-path error the expected outcome?
