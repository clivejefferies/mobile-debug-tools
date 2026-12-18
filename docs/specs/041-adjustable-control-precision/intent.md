# Intent 041 — Benchmark and harden adjustable-control precision

- **Source**: [clivejefferies/mobile-debug-tools#88](https://github.com/clivejefferies/mobile-debug-tools/issues/88) (originally from `docs/ROADMAP.md`, Adjustable Control Precision Hardening; priority 12 of 13)
- **Originator**: Repository maintainer (`clivejefferies` / Clive Jefferies) via GitHub issue `#88`
- **Date**: 2026-12-17
- **Status**: Approved by maintainer on 2026-12-17 ("ok") — Stage 2 investigation/benchmarking and specification authorized.

## Problem

Existing `adjust_control` (`src/interact/adjustment/`) already uses bounded tap/gesture attempts and fresh read-back verification, but remaining convergence failures need to be benchmarked and reproduced before changing its strategy.

## Desired outcome and observable success criteria

Across MCP clients on Android and iOS (reporting each platform's coverage separately):

1. **Repeatable baselines**: Establish continuous, snapped/quantized, vertical, and custom-control baselines recording target value, tolerance, attempts, latency, and actual read-back outcome.
2. **Evidence-led diagnosis**: Identify any measured failure in thumb/track targeting, tap/drag selection, or convergence; retain negative results if no defect is found.
3. **Minimal, bounded fix**: If a defect is reproduced, apply the smallest supported fix with bounded attempts/deadlines, fresh target resolution, and honest unsupported outcomes.
4. **Demonstrated improvement**: Show fewer attempts or improved convergence against the same baseline without widening tolerance or weakening assertions.
5. **Edge-case verification**: Verify stale/non-actionable controls, changed ranges, and boundary values.

## Constraints, exclusions, and open questions

- **Constraints**: Reuse existing `adjust_control` and `src/interact/adjustment/` architecture; do not implement another adjustable-control API. Preserve existing contracts and tolerances.
- **Exclusions**: Do not change `adjust_control` strategy without a reproduced precision failure.
- **Open questions for Stage 1 approval**:
  1. **Target platforms & fixtures**: Should Stage 2 benchmarking cover Android only if no iOS simulator/device or iOS slider fixture is available, or do you want an iOS fixture/benchmark included as well?
  2. **Scope if no defect reproduces**: If benchmarking finds no convergence defect on the tested controls, is a negative-result benchmark report + regression/edge-case test coverage sufficient to close `#88`?
