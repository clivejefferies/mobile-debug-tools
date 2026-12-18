# Intent 042 — Evidence-based diagnostic log filtering

- **Source**: [clivejefferies/mobile-debug-tools#87](https://github.com/clivejefferies/mobile-debug-tools/issues/87) (originally from `docs/ROADMAP.md`, Signal-Oriented Diagnostic Filtering; priority 9 of 13)
- **Originator**: Repository maintainer (`clivejefferies` / Clive Jefferies) via GitHub issue `#87`
- **Date**: 2026-12-18
- **Status**: Approved by maintainer on 2026-12-18 (delegated recommended tool-surface, noise-handling, and privacy/redaction choices to agent)

## Problem

Existing `get_logs` (`src/server/definitions/observe.ts`, `src/observe/android/logs.ts`, `src/observe/ios/logs.ts`) already supports `appId`/`pid`, `tag`, `level`, `contains`, `since_seconds`, and `limit`/`lines` filters, returning flat log entries and basic `crashLines`. Agents debugging noisy Android and iOS logs lack an opt-in, structured diagnostic signal view that separates actionable failures from background noise without duplicating existing filters or claiming that temporal proximity or relevance proves causality.

## Desired outcome and observable success criteria

Across MCP clients on Android and iOS (with explicit unsupported-path reporting where platform metadata or tooling is incomplete):

1. **Noisy fixture baseline & deterministic categories**: Establish a noisy fixture baseline and define deterministic, evidence-backed categories for app/system errors, crashes, timeouts, and background noise where available evidence supports classification.
2. **Opt-in structured view & provenance**: Preserve raw `get_logs` access; make diagnostic filtering opt-in and return provenance, matched rules/reasons, time bounds, truncation metadata, and explicit unknown attribution when evidence is incomplete.
3. **Evidence correlation & isolation**: Associate diagnostic output with existing `actionRef` / evidence IDs (`src/observe/evidence.ts`) without equating time proximity with causal ownership; isolate devices, apps, and concurrent consumers.
4. **Signal retention under adversarial noise**: Demonstrate that important fixture failures remain discoverable while irrelevant output is reduced, including against adversarial/misleading log text and incomplete metadata.
5. **Bounded execution, privacy & non-goals**: Bound processing and output size, protect private log content, validate Android and iOS separately with explicit unsupported coverage, and avoid unsupported causal relevance scores or automated root-cause diagnosis.

## Constraints, exclusions, and open questions

- **Constraints**: Extend only the missing structured signal view without duplicating existing `get_logs` filters (`appId`, `pid`, `tag`, `level`, `contains`, `since_seconds`, `limit`); reuse existing `evidence.ts` correlation and `src/observe/logs/` conventions; preserve existing raw `get_logs` contract.
- **Exclusions**: Do not introduce causal relevance scores, automated root-cause diagnosis, or silent dropping of raw logs when filtering is not requested.
- **Open questions for Stage 1 approval**:
  1. **Tool surface**: Should the opt-in structured signal view be an opt-in mode/parameter on `get_logs` (e.g., `diagnosticMode` / `view: 'diagnostic'` or `signalFilter: true`), or also exposed/reused in `read_log_stream` / `capture_debug_snapshot`?
  2. **Category & noise handling**: When opt-in diagnostic filtering is enabled, should filtered-out background noise be summarized by count/bounds only, or optionally retrievable via category inclusion/exclusion flags?
  3. **Privacy / redaction scope**: Are there specific sensitive log patterns (tokens, auth headers, PII) expected to be redacted/bounded in the diagnostic view, or should it focus on existing private-file/log boundaries and bounded excerpts?
