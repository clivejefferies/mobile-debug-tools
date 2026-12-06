# Implementation plan: Spec 037

[Intent](intent.md) · [Investigation](investigation.md) · [Specification](spec.md)

Approved on 2026-12-05: Stage 1 intent approved (`"Accept intent.md scope and draft spec.md"`,
post-dispatch `full` timeout degradation, and `"use emulator"`), and Stage 2
specification approved (`"yes"`). Preserve unrelated OpenCode working-tree edits.

## Affected modules and ordered checklist

- [x] Reset consecutive UI predicate counts and `wait_for_ui_change` stability
  windows on thrown/returned-error observations (`src/interact/waits/ui-wait.ts`,
  `src/interact/waits/ui-change-wait.ts`,
  `test/unit/interact/wait-observation-interruption.test.ts`).
- [x] Propagate `ACTION_TIMEOUT` across Android ADB/observation helpers
  (`src/observe/android/ui-tree.ts`, `src/observe/android/fingerprint.ts`,
  `src/utils/android/utils.ts`) and preserve post-dispatch `verificationMode: "full"`
  delivery with `verification.status: "unavailable"` + `VERIFICATION_UNAVAILABLE`
  (`src/server/handlers/action-execution.ts`, `src/server/handlers/input.ts`,
  `src/interact/index.ts`, `src/runtime/action-results.ts`).
- [x] Bound standalone `wait_for_ui` (per retry attempt), `wait_for_ui_change`, and
  `expect_element_visible` under `OperationBudget`, preserve enclosing parent
  budget `ACTION_TIMEOUT` propagation, retain resolved `device` on responses, and
  apply §2.3 timeout vs predicate-mismatch classifications
  (`src/server/handlers/interact.ts`, `src/interact/waits/ui-wait.ts`,
  `src/interact/waits/ui-wait-state.ts`, `src/interact/waits/ui-change-wait.ts`,
  `src/interact/waits/ui-change-state.ts`,
  `src/interact/assertions/visibility-assertion.ts`,
  `src/observe/readiness-service.ts`, `src/utils/resolve-device.ts`, `src/types.ts`).
- [x] Update retry/failure guidance in `src/server/definitions/{input,target,assert}.ts`,
  update `test/fixtures/contracts/tool-definitions.json`, align `docs/tools/interact.md`,
  `docs/CHANGELOG.md`, and synced plugin skills (`npm run sync:agent-plugin`), and
  add deterministic unit regression tests under
  `test/unit/server/android-transition-reliability.test.ts`.
- [x] Run `npm run verify`, execute Android `emulator-5554` journeys against built
  `dist/server.js`, verify subprocess/fixture cleanup, and record actual outcomes below.
- [x] **2026-12-06 extension**: Reject ambiguous multi-device Android selection in
  `src/utils/resolve-device.ts` (and rethrow ambiguity when `platform` is omitted),
  scope `listAndroidDevices` `getprop`/install probes to explicit `deviceId` while
  retaining all connected serials, reuse `activeDeviceContext()` in
  `getObservedAndroidDeviceMetadata` + `ToolsObserve`, overlap `wm size` with
  Attempt 1 in `collectGetUITree`, pin resolved devices across wait polls, update
  unit tests/docs, and re-verify on `emulator-5554` with the `Pixel 9 Pro` attached.

## Risks, compatibility, and rollout

- `wait_for_ui` `error.code` changes intentionally per Spec §2.3 (`TIMEOUT` on
  zero-sample or unstabilized/unsettled reads; `ELEMENT_NOT_FOUND` on observed
  default or settled `requireReady: true` mismatches).
- Updating `src/server/definitions/` intentionally updates the parity fixture
  `test/fixtures/contracts/tool-definitions.json`; check registration, schemas,
  compact byte limits, and synced plugin copies together.
- Installed Antigravity plugin (`0.0.5` pinned to `mobile-debug-mcp@0.35.0`) will
  not pick up repository changes until a future package release/plugin update;
  verify local `dist/server.js` over MCP stdio.

## Verification map

| Acceptance criterion | Planned verification |
| --- | --- |
| 1. Stability across failed reads | `node --import tsx test/unit/interact/wait-observation-interruption.test.ts` (fake clock, thrown + returned errors, `not_exists` guard) |
| 2. Bounded wait budgets & subprocess cleanup | Unit test for standalone vs parent `OperationBudget` and multi-attempt `retry`; live `emulator-5554` `Busy 35s` default `wait_for_ui` (`1500 ms`), `wait_for_ui_change` (`2500 ms`), and `expect_element_visible` (`2000 ms`) + `ps` / `adb shell ps -A` `uiautomator` check |
| 3. Timeout vs mismatch classification | Unit tests covering `0` valid reads (`TIMEOUT`), `1` late unstabilized match (`TIMEOUT`, `condition_satisfied: true`), unsettled `requireReady: true` (`TIMEOUT`), and settled `requireReady: true` mismatch (`ELEMENT_NOT_FOUND`) + `wait_for_ui_change` deadline retention; live `emulator-5554` `Expired Gate` (`E2`) and `Busy 35s` (`E4`) |
| 4. Target `device` retention | Unit assertions and live `emulator-5554` checks on `wait_for_ui`, `wait_for_ui_change`, and `expect_element_visible` (default and `requireReady: true`), plus validation-error omission check |
| 5. Action timeout fidelity (`full` pre/post-dispatch) | Unit tests for pre-dispatch `ACTION_TIMEOUT` (`not_delivered`, `retryable: true`) and post-dispatch `full` timeout (`success: true`, `delivered`, `verification.status: "unavailable"`, Spec 035 byte bound); live `emulator-5554` `E5` matrix + `get_interaction_diagnostics` |
| 6. Safe guidance & repo gates | `npm run sync:agent-plugin`, `npm run verify` (lint, quality/architecture gates, `tsc`, all `test/unit/**/*.test.ts`, plugin sync check), and Android automated smoke scripts |

## Runtime, device setup, and unavailable prerequisites

- **Toolchain**: Node `>=22` (local `v23.11.0`), ADB `37.0.3`, Android SDK `36` /
  `build-tools/36.0.0`, JDK 17+ / Android Studio JBR. CI runs Ubuntu + Node `22`,
  `javac --release 17` on `DebuggerWorker.java`, `npm pack --dry-run` file checks,
  and manual `workflow_dispatch` Android integration.
- **Device journey (`emulator-5554`, Android 16, API 36)**:
  - Starting state: awake, unlocked disposable emulator; record prior foreground
    package; confirm `tools.mobiledebug.transitionprobe113` absent.
  - Actions: install `Probe 113`, exercise delayed gate (`E1`), settled expired
    gate (`E2`), `12 s` transient `uiautomator` failure + recovery (`E3`), `35 s`
    active transition bounded default/`requireReady` waits + subprocess check (`E4`),
    and pre/post-dispatch `full` + `light` tap timeouts (`E5`).
  - Evidence & cleanup: record `dist/server.js` SHA-256, wall timings, payloads,
    and screenshots; terminate/uninstall `Probe 113`, remove temp build dir, and
    restore prior foreground package.
- **Out-of-run / unavailable targets**:
  - Physical `Pixel 9 Pro` (`adb-51181FDAP0031Y-gxy7FO._adb-tls-connect._tcp`):
    interactive checks skipped per maintainer direction (`"use emulator"`) and
    physical-device safety policy; read-only baseline recorded in
    [investigation.md](investigation.md).
  - iOS simulator: no simulator is currently booted, which blocks the iOS half of
    `npm run test:device`; shared-code iOS behaviour is covered by unit tests and
    any unrun iOS live smoke check will be reported explicitly.

## Verification results (2026-12-06)

Build identity: `dist/server.js` SHA-256
`0b6c1b9f070bf3fe00fe149ac0cf3128740304b1671ca7a8e4579e3f74966104`, final
`dist/**/*.js` tree SHA-256
`909d7e131ab763f46ce5c4082878e599f57fc3dfd59db46e33fa4deb7a5d95bf` (initial Spec 037
pass: `69c114f950b42d0a04a73cd5d512e73b6a8cf3d8f73b2233acfdf9fa8320d3e6`), Node `v23.11.0`.

| Check | Target / command | Status | Outcome summary |
| --- | --- | --- | --- |
| Maintainer suite | `npm run verify` | **PASS** | ESLint, `check:quality`, `check:architecture` (779 edges), `tsc`, all `test/unit/**/*.test.ts` (including `wait-observation-interruption.test.ts`, `android-transition-reliability.test.ts`, `tool_definitions_parity.test.ts`), and `check:agent-plugin` passed |
| CI parity checks | `javac --release 17 --add-modules jdk.jdi` + `npm pack --dry-run` | **PASS** | `DebuggerWorker.java` compiled cleanly; package tarball contains all required runtime/debugger/wait files |
| `V1` Delayed arrival | `emulator-5554` (Android 16, API 36), `Probe 113` | **PASS** | `tap_element` (`none`, `compact`, `2,925 ms`) reported `delivered`; `wait_for_ui` (`requireReady: true`, `9,240 ms`) converged on `"Onboarding Complete"` (`settled`, `device.id: "emulator-5554"`) |
| `V2` Settled mismatch | `emulator-5554`, `Probe 113` `"Expired Gate"` → `"Session no longer active"` | **PASS** | Default `wait_for_ui` (`5,000 ms`) finished in `5,012.4 ms` (`ELEMENT_NOT_FOUND`, `device_id: "emulator-5554"`); `requireReady: true` `wait_for_ui` (`8,000 ms`) finished in `8,006.2 ms` (`ELEMENT_NOT_FOUND`, `readiness: "settled"`, `device_id: "emulator-5554"`) |
| `V3` Active `Busy 35s` transition & cleanup | `emulator-5554`, `Probe 113` `50 ms` accessibility updates | **PASS** | Default `wait_for_ui` (`1,500 ms`) bounded to `1,505.2 ms` (`TIMEOUT`, down from `36,886 ms`); `wait_for_ui_change` (`requireReady: true`, `2,000 ms`) bounded to `2,004.9 ms` (`sample_count: 0`); `expect_element_visible` (`2,000 ms`) bounded to `2,005.9 ms` (`TIMEOUT`); `0` lingering `uiautomator` processes on host or emulator; fresh `get_ui_tree` recovered immediately after reset |
| `V4` Action timeout fidelity | `emulator-5554`, `Probe 113` `full` verification pre/post-dispatch | **PASS** | Post-dispatch `full` timeout (`5,510.4 ms`) preserved `success: true`, `delivery_status: "delivered"`, `verification.status: "unavailable"`, `VERIFICATION_UNAVAILABLE` (`1,031` UTF-8 bytes, ~`258` tokens `ceil(bytes/4)`), diagnostics lookup `ui_fingerprint_after: null` without replay; pre-dispatch `full` timeout (`2,007.2 ms`) reported `failure_code: "ACTION_TIMEOUT"`, `not_delivered`, `retryable: true` |
| Android interaction regression | `MCP_INTERACTION_DEVICE=emulator-5554 node --import tsx test/device/automated/interact/interaction.android.test.ts` | **PASS** | Clickable wait, handle tap, visible/state assertions, `run_journey`, SeekBar convergence, and fixture cleanup passed |
| Emulator cleanup | `emulator-5554` | **PASS** | `tools.mobiledebug.transitionprobe113` and `dev.mobiledebugmcp.debugfixture` uninstalled (`pm path` empty), temp dirs deleted, prior foreground app restored |
| Multi-device ambiguity & targeted ADB discovery (2026-12-06 extension) | `emulator-5554` + wireless `Pixel 9 Pro` attached (`spec037-extension-verification.json`) | **PASS** | Omitted-`deviceId` `get_ui_tree` (`895 ms`) and `tap` (`905 ms`, `not_delivered`, `dispatch_started: false`) failed fast with `"Multiple matching devices found"` without touching the Pixel; explicit `emulator-5554` `device_resolution_ms` dropped from `664–868 ms` to `215–352 ms` on single observations and from `1,089–1,204 ms` to `318.9 ms` across a 2-poll `wait_for_ui` (~71–74% resolution reduction) |
| Physical Pixel interactive checks | `adb-51181FDAP0031Y-gxy7FO._adb-tls-connect._tcp` (Android 17) | **UNRUN** | Skipped per maintainer `"use emulator"` instruction and asleep/locked personal-device safety rule; read-only baseline recorded in [investigation.md](investigation.md) |
| Full `npm run test:device` (iOS leg) | Local host | **BLOCKED / UNRUN** | No iOS simulator is booted (`compact-results.smoke.ts` requires a booted iOS simulator); iOS shared-code paths verified in unit tests only |
