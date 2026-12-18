# Plan 042 — Evidence-based diagnostic log filtering

- **Intent**: [intent.md](intent.md)
- **Spec**: [spec.md](spec.md)
- **Approval**: Maintainer approved intent and spec on 2026-12-18 (`ok`)

## Affected files and modules

- `src/contracts/diagnostic-logs.ts` — shared `DiagnosticCategory`, `DiagnosticLogsOptions`, validation helper (`validateDiagnosticLogsOptions`)
- `src/types.ts` — `DiagnosticLogResult`, `DiagnosticSignalEntry`, and optional `diagnostic` fields
- `src/observe/logs/redact.ts` — bounded excerpt & conservative secret/token redaction helper
- `src/observe/logs/diagnostic-filter.ts` — pure deterministic classifier, noise summary, provenance, time bounds, truncation, and `evidence_correlation` builder
- `src/observe/index.ts` — extend `ToolsObserve.getLogsHandler` to accept diagnostic options and return `diagnostic` when `diagnosticMode: true`
- `src/server/definitions/observe.ts` — add `diagnosticMode`, `includeCategories`, `maxDiagnosticEntries` to `get_logs` tool schema
- `src/server/handlers/observe.ts` — parse/validate diagnostic options in `handleGetLogs`, omit duplicate `{ logs }` block when `diagnosticMode: true`
- `test/unit/observe/diagnostic-logs.test.ts` & `test/unit/index.ts` — unit tests for Android/iOS noisy fixtures, adversarial text, incomplete metadata, redaction, truncation, `actionRef` isolation, and schema validation
- `docs/tools/observe.md`, `docs/tools/TOOLS.md`, `docs/CHANGELOG.md` — document opt-in diagnostic filtering

## Implementation checklist

1. Create `src/contracts/diagnostic-logs.ts` with category constants and `validateDiagnosticLogsOptions`.
2. Add `DiagnosticLogResult` / `DiagnosticSignalEntry` types in `src/types.ts`.
3. Implement `src/observe/logs/redact.ts` (bounded excerpt + pattern redaction).
4. Implement `src/observe/logs/diagnostic-filter.ts` (pure classifier, attribution, noise summary, time bounds, truncation, provenance, evidence correlation).
5. Wire `diagnosticMode`, `includeCategories`, and `maxDiagnosticEntries` into `src/observe/index.ts`, `src/server/definitions/observe.ts`, and `src/server/handlers/observe.ts`.
6. Add unit tests in `test/unit/observe/diagnostic-logs.test.ts` and register in `test/unit/index.ts`.
7. Update `docs/tools/observe.md`, `docs/tools/TOOLS.md`, and `docs/CHANGELOG.md`.
8. Run `npm run verify` and update this plan with actual results.

## Verification mapping

| Acceptance Criterion | Verification | Status |
| --- | --- | --- |
| 1. Raw `get_logs` preserved | `test/unit/observe/get_logs.test.ts`, `ios-getlogs.test.ts`, `diagnostic-logs.test.ts` | Pass |
| 2. Opt-in `result.diagnostic` & no duplicate `{ logs }` | `diagnostic-logs.test.ts` (`handleGetLogs` + `ToolsObserve.getLogsHandler`) | Pass |
| 3. Android & iOS noisy baselines | `diagnostic-logs.test.ts` (Android & iOS fixture logs) | Pass |
| 4. Adversarial text & incomplete metadata | `diagnostic-logs.test.ts` (benign error/crash strings, null pid/timestamp/tag) | Pass |
| 5. `actionRef` / device isolation | `diagnostic-logs.test.ts` (`evidence.ts` correlation + `event_time_comparable: false`) | Pass |
| 6. Redaction & bounded output | `diagnostic-logs.test.ts` (Bearer/token/key/JWT redaction, 512-char excerpt, `maxDiagnosticEntries`) | Pass |
| 7. Schema validation (`INVALID_ARGUMENT`) | `diagnostic-logs.test.ts` (invalid category, out-of-range max, options without `diagnosticMode`) | Pass |
| 8. Quality, architecture, build, docs | `npm run verify` (`eslint`, `check:quality`, `check:architecture`, `tsc`, `test:unit`, `check:agent-plugin`) | Pass |

## Verification results

- `npx tsx test/unit/observe/diagnostic-logs.test.ts`: PASS (`diagnostic-logs unit tests passed`)
- `npx tsx test/unit/server/tool_definitions_parity.test.ts`: PASS (`PASS public tool-definition compatibility baseline`)
- `npm run verify`: PASS (exit 0; ESLint, `check:quality`, `check:architecture`, `tsc`, `test:unit`, and `check:agent-plugin` all passed)
- `npm run test:device`: Not run (the automated device smoke suite was not executed; supplementary live `get_logs` checks ran against the booted Android emulator and iOS simulator below).
- **Live Android emulator check (`emulator-5554`, Android 17, `sdk_gphone16k_arm64`, `dist/server-core.js`)**: **PASS**
  - `get_logs` (`limit: 30`, raw): returned 2 content blocks, 30 entries, `diagnosticMode: false`.
  - `get_logs` (`limit: 30`, `diagnosticMode: true`): returned 1 content block, 30 inspected entries (`app_error: 1`, `unknown: 29`), `unsupported_signals: ["missing_pid_attribution"]`, `evidence_association: "none"`, `event_time_comparable: false`.
- **Live iOS simulator check (`F9243BAF-62A8-4990-8A99-17F527F56FDA`, iPhone 17 Pro, iOS 26.4, `dist/server-core.js`)**: **PASS**
  - `get_logs` (`limit: 30`, `since_seconds: 120`, raw): returned 2 content blocks, 30 entries, `diagnosticMode: false`.
  - `get_logs` (`limit: 30`, `since_seconds: 120`, `diagnosticMode: true`): returned 1 content block, 30 inspected entries (`unknown: 30`), `unsupported_signals: ["missing_pid_attribution"]`, `evidence_association: "none"`, `event_time_comparable: false`.
