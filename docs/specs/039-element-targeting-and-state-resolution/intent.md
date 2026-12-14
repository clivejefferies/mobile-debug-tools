# Intent 039 — Element targeting and state resolution accuracy

- **Source**: [clivejefferies/mobile-debug-tools#118](https://github.com/clivejefferies/mobile-debug-tools/issues/118)
- **Originator**: Repository maintainer (`clivejefferies` via GitHub issue `#118`, relaying agent feedback)
- **Date**: 2026-12-14
- **Status**: Approved on 2026-12-14 (`sounds good` from maintainer)

## Problem

An agent using the Mobile Debug Tools plugin on Android reported that element targeting was the roughest part of the workflow:

> Element targeting was the roughest part. The tool sometimes selected a text label instead of its tappable parent, and one enabled-state check read the wrapper instead of the disabled button. I used screenshots for the taps and checked the raw Android accessibility tree to resolve the discrepancy.

Current inspection shows two related root causes:
1. **Tappable parent resolution**: `find_element` (`ancestor()` in `src/interact/targeting/candidate-ancestor.ts`) stops climbing as soon as a parent has `enabled === true` (true for most Android layout wrappers) or `focusable === true`, and `tap_element` (`_resolveActionableAncestor()` in `src/interact/targeting/element-helpers.ts`) stops on `focusable` or semantic traits without checking `clickable` or climbing past disabled labels.
2. **Wrapper vs. control matching in `expect_state`**: `expect_state` (`_findFirstMatchingElement()` in `src/interact/targeting/element-helpers.ts`) picks the first pre-order match in the UI tree, where outer wrappers appear before inner buttons and can share text/content-desc/resource-id.

## Desired outcome and observable success criteria

Across all MCP clients (primarily Android, while preserving iOS compatibility):

1. `find_element` and `tap_element` resolve text labels to their actual clickable/tappable parent rather than returning a non-clickable text label or stopping at an unclickable `enabled`/`focusable` wrapper.
2. `expect_state` evaluates state properties (such as `enabled`) on the intended interactive control rather than an outer wrapper, or clearly surfaces ambiguity when multiple nodes match a selector.
3. Regression unit tests cover both scenarios (nested label inside clickable parent with intermediate enabled wrappers; disabled button inside enabled wrapper sharing selector attributes), and device verification confirms the fix on an Android target if available.

## Constraints, exclusions, and open questions

- **Constraints**: Preserve existing MCP tool names and backwards-compatible response shapes; keep iOS behavior intact (`semantic.is_clickable` / `tap` action).
- **Exclusions**: No new OCR/vision-based tap fallback in this scope; focus on deterministic accessibility-tree targeting and state resolution.
- **Open questions for Stage 1 approval**:
  1. When `expect_state` with a `selector` matches both a container/wrapper and an inner interactive control (e.g. a disabled `Button`), should it automatically prefer the interactive/control node (with match/selection metadata) or fail as ambiguous unless disambiguated?
  2. In `find_element` / `tap_element`, should `clickable` (and iOS semantic tap actionability) be required when climbing ancestors for tap targets, rather than stopping on `enabled` or `focusable` alone?
