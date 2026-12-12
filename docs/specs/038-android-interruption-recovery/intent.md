# Intent 038 — Recovery and resource visibility after Android interruption

- **Source**: [clivejefferies/mobile-debug-tools#114](https://github.com/clivejefferies/mobile-debug-tools/issues/114)
- **Originator**: Repository maintainer (`clivejefferies` via GitHub issue `#114`)
- **Date**: 2026-12-06
- **Status**: Approved on 2026-12-06 (Stage 1 approved with all 4 lifecycle/reporting fixes + recovery workflow docs & skill guidance, and isolated headless `Pixel_9_Pro` AVD verification on `emulator-5554` leaving physical `Pixel 9 Pro` untouched)

## Problem

During an Android debugging journey, an interruption left both the disposable/test emulator and the active test session unavailable, requiring manual restart of both. Because the original report lacked launcher, server build, signal, and lifecycle logs, operators and agents could not tell from MCP diagnostics whether the emulator had stopped with its AVD intact, the AVD had been deleted, or only in-memory MCP/harness session state was lost—creating a risk of replaying uncertain actions or falling back onto an attached physical phone (`Pixel 9 Pro`).

## Desired outcome and observable success criteria

Across all MCP clients on Android (preserving iOS compatibility):

1. Establish resource ownership across `mobile-debug-mcp`, test harnesses, CI, and external emulator launchers, reproducing safe interruption/stop scenarios without touching unrelated devices.
2. Make retained, stopped, offline, and unrecoverable resources/sessions explicit in owning tools (`get_system_status`, `list_devices`, log streams, and benchmark/test harness reports), fixing confirmed lifecycle defects (multi-device `logcat` probe failure, `offline` device selection/misclassification, log-stream shutdown/stale-file leaks, and overwritten harness interruption reasons).
3. Document a minimal post-interruption recovery workflow in tool docs and synced agent-plugin skills that rediscovers targets, pins `deviceId`, restarts only required owned resources, and gathers fresh app-state evidence without replaying uncertain actions.

## Constraints, exclusions, and open questions

- **Exclusions**: No persistent cross-restart MCP sessions, no automatic emulator/AVD creation or boot inside MCP tools, and no automatic action/test replay.
- **Safety constraint**: Never wake, unlock, install on, or mutate the attached physical `Pixel 9 Pro`; verify interruption/recovery only with unit tests and isolated disposable/test emulator checks.
- **Resolved Stage 1 decisions (2026-12-06)**:
  - Scope includes all four lifecycle/reporting fixes (`get_system_status` multi-device `logcat` + AVD/device-state reporting, `list_devices` / `resolveTargetDevice` `offline`/`unauthorized` handling, log-stream shutdown + status/truncation fixes, and latency-harness primary-failure preservation) plus post-interruption recovery workflow documentation and synced skill guidance.
  - Device verification will boot the local `Pixel_9_Pro` AVD headlessly on `emulator-5554` for isolated interruption/recovery checks while leaving the physical `Pixel 9 Pro` untouched.
