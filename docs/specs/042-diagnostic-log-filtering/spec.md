# Spec 042 — Evidence-based diagnostic log filtering

- **Intent**: [intent.md](intent.md)
- **Source**: [clivejefferies/mobile-debug-tools#87](https://github.com/clivejefferies/mobile-debug-tools/issues/87)
- **Date**: 2026-12-18
- **Status**: Approved by maintainer on 2026-12-18 (`ok`)

## 1. Overview and tool surface

Extend `get_logs` (`src/server/definitions/observe.ts`, `src/server/handlers/observe.ts`, `src/observe/index.ts`) with an opt-in structured diagnostic signal view. Raw `get_logs` access and its default response shape remain completely unchanged when `diagnosticMode` is omitted or `false`.

### Input schema additions (`get_logs`)

Existing parameters (`platform`, `appId`, `deviceId`, `pid`, `tag`, `level`, `contains`, `since_seconds`, `limit`, `lines`, `actionRef`) are preserved without duplication. Add optional parameters:

- `diagnosticMode`: `boolean` (default `false`) — enables evidence-based classification and structured signal output.
- `includeCategories`: `string[]` (optional; allowed values: `'crash' | 'app_error' | 'system_error' | 'timeout' | 'background_noise' | 'unknown'`) — when `diagnosticMode` is `true`, selects which categories appear in `diagnostic.signals`. Defaults to `['crash', 'app_error', 'system_error', 'timeout', 'unknown']` (retaining signals and summarizing `background_noise` by count/bounds). Invalid category values or passing `includeCategories` / `maxDiagnosticEntries` without `diagnosticMode: true` fails before collection with `INVALID_ARGUMENT`.
- `maxDiagnosticEntries`: `number` (optional integer, `1..200`, default `50`) — bounds the number of signal entries returned in `diagnostic.signals` (most recent first or ordered oldest → newest within the cap, with explicit truncation metadata).

### Response & error shape (`diagnosticMode: true`)

`get_logs` continues to return its two JSON text blocks (`{ device, result, evidence }` and `{ logs }`). When `diagnosticMode: true`:
- `result.diagnosticMode` is `true`.
- `result.diagnostic` is added with:
  - `schema_version`: `'1.0'`
  - `categories_included`: `DiagnosticCategory[]`
  - `counts_by_category`: `Record<DiagnosticCategory, number>` (over the inspected entries before `maxDiagnosticEntries` truncation)
  - `noise_summary`: `{ suppressed_count: number, by_rule: Record<string, number>, time_bounds: { earliest: string | null, latest: string | null } }`
  - `time_bounds`: `{ earliest: string | null, latest: string | null, entry_count_with_timestamp: number, entry_count_without_timestamp: number }`
  - `truncation`: `{ inspected_count: number, returned_signal_count: number, max_diagnostic_entries: number, truncated: boolean, raw_limit_applied: number }`
  - `provenance`: `{ platform: 'android' | 'ios', device_id: string, collection_source: string, app_id: string | null, pid_scope: number | null, unsupported_signals: string[] }`
  - `evidence_correlation`: `{ session_id: string | null, correlation_id: string | null, action_id: string | null, association: string | null, event_time_comparable: false, causality_note: 'Evidence association and time bounds do not prove causal ownership.' }` (populated from `evidence.ts` context when available; never infers causality from time proximity)
  - `signals`: array of `DiagnosticSignalEntry`:
    - `category`: `'crash' | 'app_error' | 'system_error' | 'timeout' | 'background_noise' | 'unknown'`
    - `rule_id`: `string` (deterministic rule identifier, e.g. `crash.fatal_exception`, `timeout.anr`, `noise.gc_routine`)
    - `reason`: `string` (concise evidence-backed explanation of why the rule matched)
    - `attribution`: `'app' | 'system' | 'unknown'` (based strictly on observed PID/package/process/tag evidence; `'unknown'` when metadata is missing or ambiguous)
    - `redacted`: `boolean`
    - `entry`: `StructuredLogEntry` (bounded message excerpt, max 512 chars, with sensitive tokens redacted)
- The second text block `{ logs }` returns the filtered raw `StructuredLogEntry[]` only when `diagnosticMode` is `false`; when `diagnosticMode` is `true`, `{ logs }` is omitted or empty `[]` (let's omit `{ logs }` or return `{ signals_only: true }`? Returning `{ logs: [], diagnostic_mode: true }` or omitting the second block keeps output bounded—omitting the duplicate raw `{ logs }` block when `diagnosticMode: true` directly satisfies "irrelevant output is reduced" while preserving raw access via `diagnosticMode: false`).

## 2. Deterministic classification rules and adversarial resilience

Classification is pure, deterministic, and implemented in `src/observe/logs/diagnostic-filter.ts` (zero `any`, no native I/O):

1. **Precedence**: `crash` → `timeout` → `app_error` / `system_error` → `background_noise` → `unknown`.
2. **Evidence-backed matching**:
   - `crash`: fatal exception / signal markers (`FATAL EXCEPTION`, `AndroidRuntime`, `Fatal signal`, `SIGSEGV`, `SIGABRT`, `EXC_BAD_ACCESS`, `EXC_CRASH`, `Terminating app due to uncaught exception`, `*** Terminating app`) at `ERROR`/`WARN` or crash-header structure.
   - `timeout`: ANR / watchdog / explicit timeout failures (`ANR in`, `Application Not Responding`, `Input dispatching timed out`, `SocketTimeoutException`, `TimeoutException`, `timed out after`, `watchdog`) when `level` is `WARN`/`ERROR` or explicit timeout structure.
   - `app_error` vs `system_error`: `ERROR`/`WARN` entries (or exception stack frames) attributed to `'app'` when PID matches scoped app PID or tag/subsystem matches `appId`/process name; `'system'` when known system tag/subsystem (`SystemServer`, `ActivityManager`, `WindowManager`, `SpringBoard`, `launchd`, `kernel`) and not app-PID; `'unknown'` when neither app nor system attribution is established.
   - `background_noise`: routine `VERBOSE`/`DEBUG`/`INFO` chatter from known noisy subsystems/tags (e.g., `GC`, `Choreographer` routine skips below threshold, `OpenGLRenderer`, `AudioTrack`, `Thermal`, `com.apple.CoreAnalytics`, `com.apple.runningboardd`) that contain no crash/timeout/error indicators.
   - `unknown`: entries that do not match a deterministic rule or lack level/tag/message evidence.
3. **Adversarial / misleading text**:
   - Benign `INFO`/`DEBUG` messages mentioning words like `"error"` or `"crash"` in user/UI strings (e.g., `"Loaded ErrorScreen"`, `"crash_report_enabled=false"`, `"timeout_ms=5000"`) must NOT be promoted to `crash` or `timeout` without error/warn level or structural failure markers.
   - Incomplete metadata (`timestamp: null`, `pid: null`, `tag: ''`) never crashes the classifier and yields `attribution: 'unknown'` and accurate `entry_count_without_timestamp`.

## 3. Platform differences, bounds, privacy, and concurrency

- **Android vs iOS**:
  - Both platforms share the pure classifier in `src/observe/logs/diagnostic-filter.ts`.
  - Android provides `pid` and `tag` via `logcat -v threadtime`; iOS provides `subsystem:category` (`tag`) and `pid` via `log show --style syslog` where available.
  - When iOS `pid` or `subsystem` is missing (`pid: null`, `tag: ''`), `provenance.unsupported_signals` explicitly notes `['missing_pid_attribution']` / `['missing_tag_attribution']` rather than guessing.
- **Bounds & timeouts**:
  - Processing is linear `O(N)` over collected entries, with message inspection capped at `2048` chars per line and returned excerpts capped at `512` chars.
  - `maxDiagnosticEntries` is bounded to `[1, 200]` (default `50`).
  - Existing collection timeouts (`execAdb` / `iosExecCommand`) and `limit` caps apply unchanged.
- **Privacy & redaction**:
  - Before returning `DiagnosticSignalEntry.entry.message`, redact common secret patterns (`Bearer <token>`, `Authorization: ...`, `api_key=...`, `token=...`, `password=...`, `secret=...`, JWT-like `eyJ...` strings) with `[REDACTED]` and set `redacted: true`.
- **Device/app isolation & concurrency**:
  - Classification is stateless per call (no shared mutable state across devices, apps, or concurrent `get_logs` calls).
  - `evidence_correlation` reads the per-async-context `evidence.ts` store and device-isolated `actionRef` without cross-device leakage.

## 4. Acceptance criteria

1. `get_logs` without `diagnosticMode` (or `diagnosticMode: false`) preserves exact existing output and behaviour.
2. `get_logs` with `diagnosticMode: true` returns `result.diagnostic` with deterministic `signals`, `counts_by_category`, `noise_summary`, `time_bounds`, `truncation`, `provenance`, `evidence_correlation`, and no duplicate raw `{ logs }` payload.
3. Noisy fixture baseline (Android and iOS) demonstrates that `crash`, `timeout`, `app_error`, and `system_error` failures remain discoverable while `background_noise` is suppressed and summarized.
4. Adversarial/misleading log text (`"crash_report_enabled=false"`, `"Loaded ErrorScreen"`, `"timeout_ms=5000"` at `INFO`/`DEBUG`) is not misclassified as `crash`/`timeout`, and incomplete metadata produces `attribution: 'unknown'` and accurate timestamp bounds.
5. `actionRef` / `evidence.ts` correlation populates `evidence_correlation` with `event_time_comparable: false` and explicit non-causality note, isolated across devices/apps and concurrent calls.
6. Sensitive tokens/auth headers/passwords in matched signal excerpts are redacted (`redacted: true`), and output/entry lengths are bounded.
7. Invalid `includeCategories` or `maxDiagnosticEntries` (or passing them when `diagnosticMode` is not `true`) fails cleanly with `INVALID_ARGUMENT`.
8. Unit tests cover Android and iOS fixtures, adversarial inputs, redaction, bounds/truncation, `actionRef` isolation, and schema validation; `docs/tools/observe.md`, `docs/tools/TOOLS.md`, and `docs/CHANGELOG.md` are updated.

## 5. Affected modules and risks

- **Affected modules**: `src/types.ts`, `src/contracts/` (diagnostic filter contract & validation), `src/observe/logs/diagnostic-filter.ts` (new pure classifier), `src/observe/logs/redact.ts` (new pure redaction helper, if split for <80-line functions), `src/observe/android/logs.ts`, `src/observe/ios/logs.ts`, `src/observe/index.ts`, `src/server/definitions/observe.ts`, `src/server/handlers/observe.ts`, `test/unit/observe/`, `docs/`.
- **Risks & assumptions**: Logcat and `simctl log show` formats vary across OS versions; unknown or unparsed formats safely fall back to `unknown` attribution and `unknown` category rather than failing.
