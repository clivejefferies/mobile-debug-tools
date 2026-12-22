# Changelog

[Documentation](README.md)

Entries describe their release at the time it was recorded. Historical source
paths and commands may have moved; use the [contribution guide](../CONTRIBUTING.md)
and [tool reference](tools/TOOLS.md) for the current checkout.

All notable changes to the **Mobile Debug MCP** project will be documented in this file.

## [Unreleased]

## [0.41.0]

- Update the agent plugin to `0.0.15`, pinned to MCP `0.41.0`.

- Add configurable server-level default `responseMode` for action tools (`#130`, `Spec 048`):
  - Added `--default-response-mode=compact|debug` CLI flag and `MCP_DEFAULT_RESPONSE_MODE=compact|debug` environment variable (CLI overrides env; invalid/missing values fail fast at startup).
  - Applies to the 8 compact-interaction action tools (`start_app`, `restart_app`, `tap`, `tap_element`, `swipe`, `scroll_to_element`, `type_text`, `press_back`), reflects the active default in `listTools` without mutating `toolDefinitions`, keeps built-in default `debug` and `run_journey` default `compact`, and uses resolved `responseMode` for `start_app`/`restart_app` timeout bounding.
  - Added `test/unit/server/default-response-mode.test.ts` and updated `README.md`, `docs/tools/compact-interactions.md`, and `agent-plugin/skills/mobile-debug-mcp/SKILL.md` (with `TOOL_DISABLED` and lean-context guidance for both `#127` and `#130`).

- Reduce upfront MCP tool-schema token footprint with toolset profiles (`#127`, `Spec 047`):
  - Added optional `--tools=<profiles>` / `MOBILE_DEBUG_MCP_TOOLS` filtering with named profiles `all` (default, 57 tools), `core` (37), `debugger` (11), `traces` (5), and `network` (4); CLI flag overrides env var, unknown profiles fail fast, and excluded tool calls return `isError: true` with `TOOL_DISABLED`.
  - Tightened repeated boilerplate descriptions in `src/server/tool-definitions.ts`, reducing compact serialized `all` tool definitions from 90,893 B to 86,086 B (-4,807 B) without changing `inputSchema` shapes or defaults (`core` is 68,115 B).
  - Added `test/unit/server/toolsets.test.ts` and `test/unit/server/tool_schema_budget.test.ts` (enforcing an 86,500 B budget ceiling on `all` and `core < all`).

## [0.40.2]

- Update the agent plugin to `0.0.14`, pinned to MCP `0.40.2`.

- Improve HTTP trace ergonomics, redaction precision, and iOS Simulator proxy auto-wiring (`Spec 046`):
  - Fixed JSON/header redaction: removed bare `session` from scalar secret keys, recursed into nested JSON objects instead of wiping whole subtrees (keeping payloads like `data.session` readable while redacting inner secrets), and broadened header redaction to any header containing `token`, `secret`, `key`, `auth`, or `cookie` (`firebase-instance-id-token`, etc.).
  - Added optional `restartApp: true` (with `appId`) on `start_http_trace`, an already-running Android app warning when `restartApp` is omitted, and a `NO_EVENTS_CHECK_APP_RESTART` diagnostic hint on 0-event Android proxy `get_http_trace`.
  - Added `includeHosts` / `excludeHosts` host filtering (ingestion and query time), event-driven bounded `waitForMs` (`0..30000`) on `get_http_trace`, `summaryOnly` lightweight list projection, and `eventId` single-event detail lookup.
  - Auto-injected `SIMCTL_CHILD_MCP_HTTP_PROXY=127.0.0.1:<port>` in iOS Simulator `start_app` and `restart_app` while an active iOS proxy trace owns that simulator.

## [0.40.1]

- Update the agent plugin to `0.0.13`, pinned to MCP `0.40.1`.

- Add reusable local dev CA support for Android HTTP proxy tracing (`Spec 045`):
  - Added optional `caMode` (`"persistent"` | `"ephemeral"`, defaulting to `"persistent"` on Android and `"ephemeral"` on iOS Simulator) and `rotateCa` (`boolean`) inputs to `start_http_trace`, plus `ca.mode`, `ca.reused`, and `ca.key_destroyed_on_stop` response fields (`src/contracts/http-trace.ts`, `src/observe/network/http-trace/`).
  - Stored persistent 90-day root CA files under `~/.mobile-debug-mcp/dev-ca/` (`0700` dir, `0600` private key; overridable via `MOBILE_DEBUG_MCP_CA_DIR`) while keeping leaf certs short-lived (15 minutes) in isolated per-session temp directories deleted on `stop_http_trace`.
  - Updated Android proxy `setup_guidance`, `docs/tools/observe.md`, and `agent-plugin/skills/mobile-debug-mcp/SKILL.md` to document one-time persistent CA setup and restarting already-running Android apps after `start_http_trace`.

## [0.40.0]

- Update the agent plugin to `0.0.12`, pinned to MCP `0.40.0`.

- Add session-scoped HTTPS inspection tools (`start_http_trace`, `get_http_trace`, `stop_http_trace`) (#85, Spec 044):
  - Added zero-dependency Node `node:http`/`node:tls` `CONNECT` MITM proxy with 15-minute ephemeral OpenSSL CA, plus `MCP_HTTP_INSTRUMENTATION` log ingestion for certificate-pinned apps and physical Android devices (`src/contracts/http-trace.ts`, `src/observe/network/http-trace/`).
  - Enforced pre-persistence secret redaction, opt-in bounded headers/bodies (4 KB preview cap, binary elision, 200-event ring buffer), `USER_PROXY_ACTIVE` / `DEVICE_PROXY_CONFLICT` / `UNSUPPORTED_PLATFORM` guards, and cleanup on `stop_http_trace` and server shutdown.
  - Updated `docs/tools/observe.md`, `docs/tools/TOOLS.md`, `agent-plugin/skills/mobile-debug-mcp/SKILL.md`, and `test/fixtures/contracts/tool-definitions.json`.

- Evaluate low-friction Android and iOS HTTPS inspection feasibility (#85):
  - Added self-contained pre-persistence HTTP redaction, bounded opt-in header/body capture, session isolation, ephemeral 15-minute OpenSSL CA minting, controlled local HTTPS origin, and embedded Node `CONNECT` MITM proxy harness (`test/device/automated/observe/http-inspection-support.ts` and `test/unit/observe/http-inspection-feasibility.test.ts`).
  - Added disposable cross-platform HTTPS inspection fixtures (`test/fixtures/http-inspection-app/`) and opt-in Android/iOS feasibility runner (`test/device/automated/observe/http-inspection.feasibility.test.ts`).
  - Published verified Android 17 (`emulator-5554` + read-only `Pixel 9 Pro`) and iOS 26.4 Simulator (`iPhone 17 Pro`) evidence and go/no-go assessment in `docs/specs/043-http-inspection-feasibility/report.md` without modifying public MCP schemas or runtime dependencies.

- Add opt-in evidence-based diagnostic log filtering to `get_logs` (#87):
  - Added `diagnosticMode`, `includeCategories`, and `maxDiagnosticEntries` (`1..200`) options while preserving raw `get_logs` output by default.
  - Added deterministic classification (`crash`, `app_error`, `system_error`, `timeout`, `background_noise`, `unknown`), noise summaries, time bounds, truncation metadata, provenance (`unsupported_signals`), and `evidence_correlation` with explicit non-causality notice.
  - Added conservative credential/token redaction and 512-char excerpt bounding in `src/observe/logs/redact.ts`.

## [0.39.1]

- Add `long_press` MCP tool for bounded long-press gestures across Android and iOS (#86):
  - Accepts `elementId`, `selector` (+ optional `waitFor`), or `(x, y)` coordinates with `durationMs` defaulting to `800` ms (`[300, 5000]`).
  - Integrates `expectedState` conditional-input checks, debugger pause guards, operation-budget subprocess timeouts, compact interaction responses, and explicit `capabilities` reporting.
  - Dispatches via `adb shell input swipe` on Android and `idb ui tap --duration` on iOS simulators; rejects physical iOS devices before dispatch with `UNSUPPORTED_PLATFORM`.

- Update the agent plugin to `0.0.11`, pinned to MCP `0.39.1`.

- Fix element targeting and state resolution for nested controls (#118):
  - Climb past non-clickable `enabled`/`focusable` layout wrappers in
    `find_element` and `tap_element` to select the `clickable` parent (or
    semantic tap target) instead of inner text labels or unclickable wrappers.
  - Collapse matched descendant labels into their matching clickable parent in
    `tap_element` (`resolveTapTarget`) so shared selectors do not trigger false
    `AMBIGUOUS_TARGET` errors.
  - Prefer non-container interactive controls over outer wrappers in
    `expect_state` when multiple elements match a selector, raise the default
    `stabilization_window_ms` from `1000` to `5000` for Android UI tree reads,
    and preserve `observed_state` (`failure_code: "UNKNOWN"`) if a resolved
    match times out before stabilizing.

## [0.39.0]

- Update the agent plugin to `0.0.10`, pinned to MCP `0.39.0`.

- Improve Android post-interruption diagnostics, cleanup, and recovery guidance:
  scope multi-device `get_system_status` `logcat` probes with `-s`, report real
  per-device ADB states and configured AVD inventory (`android.avds`), surface
  Android `state` in `list_devices` while preventing `offline`/`unauthorized`
  target selection or emulator misclassification, report `stream_status` and
  clean up owned log streams on server shutdown without replaying stale temp
  files, and preserve primary interruption failure codes in the latency harness.

## [0.38.1]

- Send server diagnostics to stderr so system-status, Java/Gradle discovery,
  and other tool logging cannot corrupt the MCP JSON-RPC stdout stream.
- Add a raw-stdio regression test and a lint guard against server diagnostics
  writing to stdout.
- Update the agent plugin to `0.0.9`, pinned to MCP `0.38.1`.

## [0.38.0]

- Updated the agent plugin to `0.0.8`, pinned to MCP `0.38.0`.

- Reject ambiguous multi-device Android calls (`Multiple matching devices found`)
  when `deviceId` is omitted and multiple candidates remain after filtering, scope
  `adb` `getprop`/install discovery to the requested `deviceId` while preserving
  multi-device snapshot histories, reuse resolved `DeviceInfo` metadata, overlap
  `wm size` with Attempt 1 of `uiautomator dump`, and pin resolved devices across
  wait polls.
- Bound standalone `wait_for_ui`, `wait_for_ui_change`, and `expect_element_visible`
  acquisitions within `timeout_ms`, retain resolved `device` context, propagate
  `ACTION_TIMEOUT` across Android discovery/tree helpers, preserve delivered
  `verificationMode: "full"` actions as `verification.status: "unavailable"` when
  post-action observation times out, distinguish unavailable/unstabilized UI waits
  (`TIMEOUT`) from observed predicate mismatches (`ELEMENT_NOT_FOUND`), reset wait
  stability on failed reads, and remove duplicate-tap retry guidance after dispatch.

- Stream Android accessibility dumps so a failed dump cannot replay
  the previous screen in snapshots, assertions, or element resolution.

## [0.37.0]

- Updated the agent plugin to `0.0.7`, pinned to MCP `0.37.0`.

- Android debug snapshots use one fresh UI tree for the returned hierarchy and
  screen fingerprint, removing a duplicate acquisition.

- Add an end-to-end latency benchmark with repeated mode comparisons, visible
  failed attempts, source/build identity, and opt-in timing-only request and
  subprocess diagnostics. Public tool contracts and verification are unchanged.

- Compact interaction/journey results now summarize observations, readiness, conditions and state deltas within explicit byte budgets. Detailed original results are available through session-local `get_interaction_diagnostics` references without replaying input. Debug output and response-mode defaults are unchanged.

- Report device-scoped app installation as installed, absent or unknown. Publish
  `list_devices.appId`; omit legacy installation booleans for inconclusive or
  multi-device system checks instead of reporting false absence.

- Clean up discarded iOS trace files after a recorder-stop failure when process
  exit is confirmed, while retaining the failure and protecting live recordings.

- Add timestamped device-readiness evidence to launch/interaction results and
  readiness waits, preserving dispatch outcomes and compact/journey evidence.
  Android power/keyguard blockers prevent readiness success; iOS reports
  per-signal unknown/unsupported evidence. No automatic wake or unlock.

## [0.36.0]

- Updated the agent plugin to `0.0.6`, pinned to MCP `0.36.0`.

- Add an optional iOS simulator LLDB backend to the existing debugger tools,
  including exact source-file breakpoints, bounded static inspection, stepping,
  platform-scoped pause guards and owned cleanup. A separate Swift concurrency
  fixture checks inspection around await, cancellation and recovery; verification
  coverage is recorded in specification 032. Physical iOS devices remain unsupported.

- Preserve iOS trace capture through isolated monitoring command failures; require
  three consecutive non-definitive failures before discarding, while identity and
  storage failures remain immediate and capture expiry still reconciles.

- Add optional iOS simulator Time Profiler capture through Instruments, with explicit
  device/app targeting, recording-start notification, local `.trace` validation,
  journey evidence linkage and owned cleanup. Physical devices and other templates
  remain unsupported in the initial matrix. Android tracing retains its preset.


- Added plugin `0.0.5` Antigravity compatibility and a standalone distribution
  export. Generated a Cursor-native package for its supported path variables,
  and checked/refined installation instructions for all four clients.

## [0.35.0]

- Updated the agent plugin to `0.0.4`, pinned to MCP `0.35.0`.

- Added an opt-in isolated Android coroutine debugger assessment fixture for
  suspension, dispatcher changes, nested work, stepping and cancellation, with
  explicit local dependencies. This does not add coroutine reconstruction.
- Added an opt-in isolated Kotlin debugger validation journey for named locals
  before/after assignment, compiler scope tables, stale references and app recovery.
  This adds evidence and regression coverage without changing debugger behaviour.
- Added opt-in debugger `responseMode: "compact"` to omit repeated target metadata
  from routine commands while retaining diagnostics, execution state and cleanup.
  Existing full responses remain the default; discovery and state stay complete.
- Android debugger failures now include bounded, sanitized stage/reason diagnostics
  and static recovery guidance while preserving error codes. Capability probes
  report ordered prerequisite diagnostics; terminal summaries retain failure evidence.
  Raw stderr, exception messages and app locals are excluded from diagnostics.

- **Runtime requirement:** Node.js 22 or newer is now required. Updated Sharp,
  Zod and transitive dependencies to clear the dependency audit findings; CI
  configuration now uses Node 22. Public tool definitions remain unchanged.
- Split observation, snapshot, iOS build, Android utility and system diagnostic
  responsibilities into typed services. Removed all 136 legacy quality exceptions;
  production source meets the default size, complexity, nesting and explicit-any
  limits. Added screenshot encoding and snapshot log normalization regressions.

- Split server handlers by capability, share target/execution-control contracts, and inject clocks into interaction polling services while preserving tool contracts. Added deterministic timing tests and an Android labelled-slider convergence journey.

- Added ArchUnitTS architecture checks to lint and CI for shared contracts, server boundaries, pure interaction calculations and runtime dependency cycles. Negative controls cover NodeNext resolution, aliases, dynamic imports and re-exports.

- Group interaction services by adjustment, targeting, waits and assertions; separate server schemas and handlers, and place log-derived network observations under `observe/network`. Tool contracts and behaviour are unchanged.

- Reduced `ToolsInteract` to a typed composition facade within the enforced class budget. Extracted adjustment, candidate resolution, synchronization and assertion services without new legacy exceptions, and added an isolated Android interaction journey plus a permanent default-budget regression check.

- Added code-quality gates to lint and CI for source/class/function size, complexity, nesting, explicit `any`, and interaction/runtime import boundaries. Legacy exceptions have per-symbol ceilings that cannot grow unnoticed.
- Extracted typed UI/control helpers, bounded handle storage, action-result construction and capability-specific tool definitions; clarified and typed debugger session operations and worker protocol messages while retaining public tool contracts.
- Fixed the debugger device check to fingerprint Java sources in `src/debugger/java/` after the worker relocation.

## [0.34.0]
- Added optional Android JDI runtime debugging: explicit device/process attach, source breakpoints/events, bounded stacks and shallow locals, stepping/resume, stale-reference rejection, pause-aware UI guards/readiness, expiry and owned detach/cleanup. Requires a host JDK 17+ and a running debuggable app; evaluation, mutation, native/coroutine and iOS debugging remain unsupported.
- Added optional bounded Android Perfetto capture with capability/start/status/stop/cancel tools, explicit journey trace linkage, local artifacts, process-ownership checks and retryable cleanup. iOS tracing and automatic trace analysis remain unsupported.
- Made readiness unit-test polling time deterministic while retaining exact sample-count and timeout assertions, eliminating host timer-rounding flakes.
- Isolated snapshot unit tests from physical device discovery and native handlers so they run without connected devices. Readiness deadline expiry now retains the last valid observation instead of intermittently resetting loading to unknown.

## [0.33.0]
- Fixed selector taps timing out before one normal Android UI-tree acquisition: a default single lookup now uses the action budget (5 seconds). Selector taps with exists/visible waits resolve actionable containers consistently with clickable waits; hidden/disabled labels remain protected. Acquisition timeouts retain `ACTION_TIMEOUT` instead of reporting a missing element.
- Added correlated action/observation evidence, explicit `actionRef`, phase/acquisition timestamps, conservative freshness, and bounded metadata history. Journey steps share correlation IDs; snapshot components and stream reads retain their actual device scope. Device log times remain explicitly incomparable with host dispatch times; tracing is unsupported.
- Added evidence-backed foreground UI readiness observations, bounded readiness waits, and opt-in `requireReady` for existing UI waits. Tree responses include single-sample readiness without extra reads. Unresponsive/debugger-paused signals are explicitly unsupported; iOS probes and metadata reads now respect active operation budgets.
- Added optional conditional input to `tap`, `tap_element`, `swipe`, Android `type_text`/`press_back`, and journey tap steps. A fresh snapshot check at native dispatch blocks stale or uncheckable expectations and returns condition evidence, including fresh trees in compact failures.
- Added process-scoped `snapshot_session_id` metadata to UI-tree responses so conditional expectations cannot be reused across server restarts. Successful repeated observations refresh retained revision history timestamps.

## [0.32.4]
- Removed the optional Android UI-tree bridge runtime and its APK build tooling. Android UI-tree reads use `uiautomator dump` through ADB.

## [0.32.2]
- bug fix

## [0.32.1]
- Further performance enhancements

## [0.32.0]
- Added bounded interaction verification modes, compact responses, selector-based taps, and batched journeys to reduce MCP interaction latency.

## [0.31.0]
- Added tool discovery/automation

## [0.30.2]
- improved slider interaction

## [0.30.1]
- Synced the server-reported version in `src/server-core.ts` with `package.json` so contract checks pass.
- Completed the RFC 013 wait/synchronization implementation, including scoped waits and freshness metadata.
- Completed the RFC 014 actionability implementation for taps and adjustable controls.
- Added regression coverage for subtree collection, scoped waits, snapshot deltas, and stale actionability checks.

## [0.30.0]
- Folded RFC 013 synchronization semantics into the main spec and aligned the interact docs with the shipped `wait_for_ui_change` behavior.
- Updated `wait_for_ui_change` to use a 300ms stabilization default and to reset stabilization on new in-place mutations.
- Validated the in-place UI mutation flow on an Android emulator, including a delayed state-change case.

## [0.29.0]
- Added empty resource handlers and declared the `resources` capability so Codex MCP discovery can complete the handshake against the published npm package.
- Moved the startup healthcheck behind an opt-in flag to keep the stdio protocol channel quiet by default.

## [0.28.0]
- Added structured execution trace model for all actions within the MCP runtime. It provides visibility into resolution, execution, verification, stabilization, and recovery stages.

## [0.27.0]
- defines a structured recovery and replanning model for UI interaction failures, enabling the system to respond to execution uncertainty with bounded, deterministic recovery strategies.

## [0.26.5]
- Introduces a semantic control model to improve the identification and interaction with custom and composite UI controls. 

## [0.26.4]
- Improved slider accuracy

## [0.26.3]
- updates the `find_element` tool to return detailed resolution metadata, including confidence scores,

## [0.26.2]
- unified action execution and verification model 

## [0.26.1]
- Fixed overuse of `get_network_activity`

## [0.26.0]
- RFC-003 wait/synchronization contract with `snapshot_revision`, `captured_at_ms`, and `loading_state`
- Added `wait_for_ui_change` for stable in-place UI mutations
- Updated `get_ui_tree` and `capture_debug_snapshot` to surface snapshot metadata
- Validated the new UI-change flow on an Android emulator

## [0.25.1]
- Platform-native element identity metadata for UI targeting
- Hierarchy-independent element references
- Selector confidence metadata for reliability
- Structured fallback resolution strategy

## [0.25.0]
- Introduces the `expect_state` tool and a standardized state object for UI elements across Android and iOS.

## [0.24.8]
- Improved slider interaction

## [0.24.7]
- Aligned runtime metadata with the published package version.
- Fixed stale CLI helper paths in npm scripts and the `idb` healthcheck helper.
- Simplified ESLint configuration by keeping the flat config and removing legacy config files.
- Updated CI to use the current automated device test runner.
- Tightened server handler argument parsing and added contract coverage for version and required-argument error responses.
- Scoped temporary build environment overrides to the duration of each build helper call and added regression coverage for env restoration.

## [0.24.5]
- Improved snapshots

## [0.24.4]
- Moving agents away from `wait_for_screen_change`

## [0.24.3]
- Improved output consistency

## [0.24.2]
- Fixed Android install issue
- Updated tools to have more detailed responses

## [0.24.1]
- Fixed Android install issue
- Updated tools to have more detailed responses

## [0.24.0]
- Improved execution loop

## [0.23.0]
- Added network monitoring
- Added action-outcome classification tooling for backend-driven flows without visible UI changes.

## [0.22.0]
- Added a portable `test-authoring` skill package and documented the repository's vendor-neutral skill format
- Added `AGENTS.md` as a top-level cold-start guide for autonomous agents entering the public repository
- Added `tap_element` for deterministic action execution on previously resolved `wait_for_ui` elements

## [0.21.5]
- Fixed incorrect timeout

## [0.21.4]
- Updated `wait_for_ui` with better contract and observability
- Updated `get_logs` to return more useful structured output

## [0.21.3]
- Added structured logs

## [0.21.2]
- Fixed screenshots not working and improved the tool output

## [0.21.1]
- Removed wait_for_element and renamed observe_until to wait_for_ui (obsolete references removed)

## [0.21.0]
- Added `wait_for_ui` as a tool for agents to wait for things like API requests

## [0.20.1]
- Fixed Gradle home handling for Android

## [0.20.0]
- Added `get_system_status` tool and refactored system health checks into `src/system`.
  - Provides a fast environment healthcheck (ADB availability/version, connected devices, log access, Android env vars, and basic iOS xcrun/simulator checks).
  - Designed to be fast, non-throwing, and to gate agent actions early. Unit tests added.


## [0.19.2]
- Added healthcheck improvements
- Added reusable agent skills

## [0.19.1]

- Fixed Android install issues

## [0.19.0]

- Added `wait_for_ui` interaction tool: waits for UI, log, screen fingerprint or idle conditions with configurable polling and timeout. Returns rich details on match (element info, log line, new fingerprint).


## [0.18.0]
- Added `find_element` interact tool: semantic UI element search with actionable tap coordinates and lightweight telemetry. The tool searches the UI tree for the best match by text, content description, resource-id, and class, scores candidates (exact, partial, resource-id), and returns the most relevant visible element. When a matching node is non-interactable (e.g., Compose Text child), the tool locates a clickable ancestor (parent or containing element) and returns actionable tapCoordinates (x,y). The handler also returns a `confidence` value and `telemetry` metadata (matchedIndex, matchedInteractable) to aid agent decision-making and logging. Implemented as `ToolsInteract.findElementHandler` and covered by unit tests.


## [0.17.0]
- Added `capture_debug_snapshot` observe tool: captures a full debugging snapshot including screenshot (base64), UI tree, current activity (Android), screen fingerprint, and recent logs (prefers active log stream, falls back to snapshot logs). Returns a single structured JSON object and includes per-part error fields for partial failures. Implemented as `ToolsObserve.captureDebugSnapshotHandler` and registered in the server.

## [0.16.0]
- Added `wait_for_screen_change` interact tool: polls the platform-specific `get_screen_fingerprint` until it differs from a provided `previousFingerprint`, with configurable `timeoutMs` and `pollIntervalMs` and an optional stability confirmation poll to avoid reacting to transient UI flickers. Implemented at the interact layer and delegates fingerprinting to the observe implementations (Android/iOS).
- Added unit tests covering immediate change, transient null fingerprints, stability confirmation and timeout behavior: `test/unit/interact/wait_for_screen_change.test.ts`.

## [0.15.0]
- Reorganised repository for cohesion: merged tool handlers into feature entrypoints (src/observe, src/interact, src/manage) and moved platform helpers and CLI tooling into src/utils/{android,ios,cli}.
- Added computeScreenFingerprint utility used by observe/interact to normalise UI element significance across platforms (fingerprint shared between Android and iOS implementations).

## [0.14.0]
- Added `scroll_to_element` tool: platform-aware helper that scrolls until a UI element matching a selector is visible. Supports Android and iOS with configurable options: direction, maxScrolls, and scrollAmount. Includes unit tests and device runners under `test/device/` for manual E2E validation.
- Moved scroll logic into platform-specific implementations (`src/android/interact.ts`, `src/ios/interact.ts`) and delegated from `src/tools/interact.ts` to centralise platform behaviour.
- Fixed iOS `idb` swipe arguments and improved visibility detection by using element bounds and device resolution to avoid treating off-screen elements as visible.
- Consolidated unit tests for `scroll_to_element` into `test/unit/observe/scroll_to_element.test.ts`, and removed older duplicate test files.


## [0.13.0]
- Fixed a crash in the `start_app` tool by adding validation to ensure `appId` and `platform` are provided.

## [0.12.4]
- Made projectType and platform mandatory

## [0.12.3]
- Now supports native and cross platform development platforms for building
- Add MCP_DISABLE_AUTODETECT env var to require explicit platform/projectType for deterministic agent runs. When set to 1, build/install handlers will fail if platform is not provided.
- Add unit test covering MCP_DISABLE_AUTODETECT behaviour and ambiguous project detection (test/unit/manage/mcp_disable_autodetect.test.ts).
- Improve build_and_install handler to emit a clear NDJSON event when autodetect is disabled and platform was not supplied.


## [0.12.1]
- Improve iOS build/install reliability: project auto-scan, explicit simulator destination, configurable watchdog timeout (MCP_XCODEBUILD_TIMEOUT) and retries (MCP_XCODEBUILD_RETRIES), and DerivedData fallback for locating .app artifacts.
- Make install_app capable of building iOS projects before installing so agents can autonomously fix, build, install and validate apps.
- Migrate CLI scripts into typed source modules and update npm scripts; fix ESM import paths and lint issues.
- Add preflight checks and idb resolution helpers (getIdbCmd, isIDBInstalled) and add idb_companion health checks.
- Capture build stdout/stderr into build-results/ for easier diagnostics and surfaced suggestions when KMP frameworks are missing.
- Add device test runner under test/device and gate device-dependent tests behind RUN_DEVICE_TESTS.


## [0.12.0]
- Add iOS idb integration: config-driven idb path resolution (MCP_IDB_PATH / MCP config / IDB_PATH), robust idb detection and parsing of `ui describe-all` output.
- Add reusable helpers: `isIDBInstalled()` and `getIdbCmd()` to centralise idb resolution and diagnostics.
- Ensure install_app can build binaries (xcodebuild / Gradle) before installing so agents can autonomously build, install and validate fixes.
- Add idb integration test (UI-tree + tap) and reorganise device-dependent tests under `test/device`.
- Gate device tests behind RUN_DEVICE_TESTS (device tests won't run in default CI); added `test:device` runner and updated npm scripts.
- Linting & tooling fixes: ESLint adjustments (ignore generated scripts), ESM entry fix for install-idb.ts, and various lint cleanups.
- Added `test/device/README.md` with device-test run instructions.


## [0.11.0]
- Tools refactor - broke functions into 3 distinct class types; interact (for UI manipulation), manage (for build, installing etc) and observe (observing the app whilst running)
- Add convenience method to build and install

## [0.10.0]

### Added / Changed
- Tools refactor: consolidated handlers into ToolsInteract and ToolsObserve classes to centralise tool wiring and simplify platform delegation.
- install_app now builds project directories (Gradle/xcodebuild) and supports streamed installs with robust fallbacks (adb push + pm install).
- Added log streaming utilities and improved log parsing/crash detection heuristics.
- CI: added lint and unit tests for handler parity; updated README links to docs and changelog.
- Docs: Created docs/TOOLS.md with comprehensive tool definitions and examples.


## [0.9.0] 

### Added / Changed
- install_app now builds apps when given a project directory and then installs the produced artifact (Android: Gradle wrapper assembleDebug; iOS: xcodebuild where applicable). When a workspace (.xcworkspace) is present, the iOS build uses `-workspace` instead of `-project` to support CocoaPods and multi-project setups.
- Build orchestration uses a scoped JAVA_HOME (detectJavaHome) and prefers JDK 17 when available; Gradle invocations avoid mutating global env and pass java home via `-Dorg.gradle.java.home`.
- Streaming ADB support: added `spawnAdb()` (streams stdout/stderr and returns exit code) alongside `execAdb()` (returns buffered stdout). This enables live install output and robust fallbacks.
- Resilient install flow: streamed `adb install` is attempted first; on failure MCP falls back to `adb push` + `pm install -r` to improve reliability on devices that don't support streamed install or when install times out.
- Centralised timeout logic: extracted `getAdbTimeout(args, customTimeout)` to standardise timeout selection (precedence: custom timeout > MCP_ADB_TIMEOUT/ADB_TIMEOUT env > per-command defaults — install: 120s, logcat: 10s, uiautomator dump: 20s).
- Improved types: `execAdb` / `spawnAdb` now accept `SpawnOptionsWithTimeout` (typed extension of Node's SpawnOptions with an optional timeout property).
- Linting and CI: added ESLint (unused-imports plugin), added `npm run lint` / `npm run lint:fix` scripts, and updated CI to run lint in the unit job. ESLint config converted to the flat `eslint.config.js` format.
- Tests: unit tests updated to exercise real build/install flows using fake `adb` and `gradlew` wrappers; added detectJavaHome smoke tests. Integration workflows remain manual and require device/emulator access.
- Misc: improved logging, more informative error messages, and several internal cleanups (removed redundant try/catch, consolidated helper functions).


## [0.8.0]

### Added
- **`list_devices` tool**: enumerate connected Android devices and iOS simulators. Returns device metadata (id, platform, osVersion, model, simulator, appInstalled).
- **`install_app` tool**: install an APK (.apk) on Android or an app bundle (.app/.ipa) on iOS simulators/devices. Uses `adb install -r` for Android and `simctl`/`idb` for iOS.
- **`start_log_stream`, `read_log_stream`, `stop_log_stream` tools**: stream Android logcat filtered by application PID, poll parsed entries, support incremental reads (limit/since) and basic crash detection metadata (crash_detected, exception, sample).

### Changed
- Device-selection: server handlers now use a central resolver to pick a sensible default device when `deviceId` is omitted. This reduces duplication and makes behavior deterministic when multiple devices are attached.

## [0.7.0]

### Added
- **`wait_for_element` tool**: Added ability to wait for a specific UI element to appear on screen. Polls `get_ui_tree` until timeout. Useful for waiting on app transitions or loading states.
- **`get_current_screen` tool**: Added ability to determine the currently visible activity on an Android device using `dumpsys activity activities`. Includes robust regex parsing to handle various Android versions.
- **`tap` tool**: Added ability to tap at specific screen coordinates on Android and iOS devices.
- **`swipe` tool**: Added ability to simulate swipe gestures (scroll, drag) on Android devices.
- **`type_text` tool**: Added ability to type text into focused input fields on Android devices.
- **`press_back` tool**: Added ability to simulate the Android Back button.

## [0.4.0]

### Added
- **`terminate_app` tool**: Added ability to terminate apps on Android and iOS.
- **`restart_app` tool**: Added ability to restart apps (terminate + launch) in a single command.
- **`reset_app_data` tool**: Added ability to clear app data/storage for fresh install testing.
- **Unified `capture_screenshot` tool**: Replaces `capture_android_screen` and `capture_ios_screenshot` with a single cross-platform tool. Returns both metadata and image data.
- **Environment Configuration**: Added support for `XCRUN_PATH` to configure iOS tools path (alongside existing `ADB_PATH`).
- **Smoke Test**: Added `smoke-test.ts` for end-to-end verification of toolchain.

### Security
- **Shell Injection Prevention**: Refactored Android and iOS tools to use `execFile` with argument arrays instead of string concatenation, preventing potential shell injection attacks via malicious app IDs or inputs.

### Changed
- **Response Format**: Updated all tools to return JSON metadata within `text` content blocks (instead of invalid `application/json` type) to comply with MCP spec.
- **iOS Device Metadata**: `get_logs` and `capture_screenshot` now return real device metadata (OS version, model) from the booted simulator instead of hardcoded values.
- **Android Logging**: Improved `get_logs` reliability by removing dependency on `pidof` (which caused hangs) and using robust string-based filtering. Added timeouts to prevent infinite hangs.
- **Docs**: Updated `README.md` with new tools and workflow recommendations.
- **Docs**: Created `.github/copilot-instructions.md` to assist AI agents.
