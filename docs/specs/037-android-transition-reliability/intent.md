# Android transition reliability

Date: 2026-12-05. Originator: repository maintainer, through Android session feedback.
Source: [issue #113](https://github.com/clivejefferies/mobile-debug-tools/issues/113).
Status: approved on 2026-12-05 and extended on 2026-12-06 (maintainer approved failing fast with `"Multiple matching devices found"` on ambiguous multi-device Android calls and removing redundant ADB discovery/metadata/resolution subprocesses). See [specification](spec.md).

## Problem and outcome

Android accessibility observations sometimes timed out during onboarding and
intent delivery, while a fresh observation clarified the result. Input delivery
was insufficient evidence of reaching the expected screen, and connected
emulators alongside a physical Pixel made explicit device targeting essential.

Device investigation on `emulator-5554` (Android 16) and a read-only physical
`Pixel 9 Pro` (Android 17) confirmed four server gaps beyond the installed
`0.35.0` plugin lag: default UI waits overrun `timeout_ms` by 10x–25x because
acquisitions are unbudgeted; waits conflate unavailable/unsettled observations
with settled predicate mismatches and omit resolved `device` identity; and
swallowed `ACTION_TIMEOUT` errors in Android helpers misclassify `full`
verification timeouts before dispatch as `"Device ... not found"` (`UNKNOWN`)
and after dispatch as `verification.status: "observed"`.

The desired outcome is bounded Android synchronization and unambiguous separation
of input delivery, observation availability, and verified screen state so MCP
clients know when to re-observe without replaying uncertain input.

## Proposed scope

1. Propagate `ACTION_TIMEOUT` across Android observation/device helpers so
   pre-dispatch action timeouts report `ACTION_TIMEOUT` (`retryable: true`,
   `not_delivered`) and post-dispatch `full` verification timeouts report
   unverified/unavailable post-observation without hiding delivered input
   (`retryable: false`).
2. Bound default `wait_for_ui`, `wait_for_ui_change`, and `expect_element_visible`
   device resolution and hierarchy acquisitions within their timeout budget.
3. Distinguish unavailable/unsettled wait timeouts from settled predicate
   mismatches, and retain resolved `device` context on wait/assertion responses.
4. Align `docs/tools/TOOLS.md` and `mobile-debug-mcp` guidance on multi-device
   `deviceId` selection and re-observing rather than replaying `dispatch_started: true`
   actions.
5. **Accepted 2026-12-06 revision**: Reject ambiguous multi-device Android calls
   (`>1` candidates remaining when `deviceId`, `prefer`, and uniquely-installed
   `appId` do not disambiguate) with `"Multiple matching devices found"`, and
   remove redundant Android ADB subprocess overhead (skip non-target `getprop`/install
   probes when `deviceId` is provided while retaining connected-serial snapshot
   keys, reuse already-resolved `DeviceInfo` metadata in observation/input
   adapters, overlap `wm size` with Attempt 1 of `uiautomator dump`, and pin the
   resolved device across subsequent polls of a wait).

Out of scope: helper APKs to bypass Android's `/system/bin/uiautomator` `waitForIdle`
floor, new readiness tools, automatic action replay, physical-device wake/unlock
automation, backend-completion inference, or unresponsive-app detection. Check
shared-code iOS unit compatibility without claiming iOS device verification.

## Decisions recorded and carried to `spec.md`

1. **Device verification target**: Approved on 2026-12-05 (`"use emulator"`): run interactive Android verification on disposable `emulator-5554`; do not mutate the physical `Pixel 9 Pro`.
2. **Post-dispatch `verificationMode: "full"` timeout shape**: Approved on 2026-12-05: keep `success: true` with `delivery_status: "delivered"`, `verification.status: "unavailable"`, and `VERIFICATION_UNAVAILABLE` (matching `light` mode).
3. **`wait_for_ui` timeout error codes**: Because Question 1 was answered with `"use emulator"`, [spec.md](spec.md) specifies returning `TIMEOUT` for zero-sample or unstabilized/unsettled waits and `ELEMENT_NOT_FOUND` only when valid observations found the predicate unmet, and flags this explicitly for Stage 2 acceptance.
