# Plan 043 — Low-friction HTTP inspection feasibility (#85)

- **Intent**: [intent.md](intent.md) (approved by maintainer `"ok"` on 2026-12-18)
- **Spec**: [spec.md](spec.md) (approved by maintainer `"ok"` on 2026-12-18)
- **Scope**: Bounded runnable cross-platform HTTPS feasibility assessment, unit-tested redaction/capture/proxy harness, disposable Android/iOS fixtures, opt-in device runner, and go/no-go report (`report.md` + `evidence.json`). Zero public MCP contract or `package.json` dependency changes.

## Affected files and modules

- `docs/specs/043-http-inspection-feasibility/intent.md`, `spec.md`, `plan.md`, `report.md`, `evidence.json` — full specification lifecycle and dated verification artifacts
- `test/device/automated/observe/http-inspection-support.ts` — pure redaction, bounded opt-in headers/bodies, session/device isolation, non-causal `ActionRef` association, ephemeral CA/leaf certificate generator (`openssl`), local HTTPS origin server, and embedded HTTP `CONNECT` TLS MITM proxy
- `test/unit/observe/http-inspection-feasibility.test.ts` — automated unit suite testing pre-persistence redaction, binary elision, payload/ring-buffer truncation, concurrent session isolation, `ActionRef` association, and local HTTPS MITM + direct/untrusted TLS handshakes
- `test/fixtures/http-inspection-app/build.ts`, `MainActivity.java`, `main.m`, `README.md` — disposable Android (`release_like`, `debug_user_ca`, `debug_raw_ca` variants) and iOS Simulator debug fixtures supporting `standard_https`, `pinned_https`, `direct_bypass`, and debug-only instrumentation records
- `test/device/automated/observe/http-inspection.feasibility.test.ts` — opt-in cross-platform MCP & device verification runner (`MCP_HTTP_ANDROID_DEVICE`, `MCP_HTTP_IOS_DEVICE`, `MCP_HTTP_ANDROID_PHYSICAL_READONLY`)
- `docs/tools/observe.md`, `docs/CHANGELOG.md` — clarify current `get_network_activity` log-inference boundaries and link the `#85` feasibility report

## Ordered implementation checklist

- [x] 1. Implement `http-inspection-support.ts` (pre-persistence redaction, bounded capture sessions, `ActionRef` window tagging, 15-minute ephemeral `openssl` CA/leaf minting, local HTTPS origin, and embedded Node `CONNECT` MITM proxy with both TCP and sandbox-safe `duplexPair()` transports).
- [x] 2. Add `test/unit/observe/http-inspection-feasibility.test.ts` and verify all unit cases pass.
- [x] 3. Implement `test/fixtures/http-inspection-app/` (`build.ts`, `MainActivity.java`, `main.m`, `README.md`) with Android NSC variants (`release_like`, `debug_user_ca`, `debug_raw_ca`), iOS `MCP_HTTP_PROXY` `connectionProxyDictionary` hook, leaf SPKI SHA-256 pinning mode, `Proxy.NO_PROXY` / empty-proxy bypass mode, and opt-in structured debug instrumentation output.
- [x] 4. Implement `test/device/automated/observe/http-inspection.feasibility.test.ts` with pre-flight safety checks, MCP server UI verification (`get_ui_tree` / `tap_element` / `start_app`), structured log/proxy comparison, and `finally` cleanup assertions.
- [x] 5. Run live feasibility checks on `emulator-5554` (Android API 37 `user`), `F9243BAF-62A8-4990-8A99-17F527F56FDA` (`iPhone 17 Pro`, iOS 26.4 Simulator), and read-only probe on `adb-51181FDAP0031Y-gxy7FO._adb-tls-connect._tcp` (`Pixel 9 Pro`, API 37 `user`).
- [x] 6. Record measured evidence, hashes, backend comparison (Node TLS MITM vs. `mockttp@4.7.0` vs. `mitmdump` vs. debug instrumentation), and go/no-go recommendation in `report.md` and `evidence.json`; align `docs/tools/observe.md`, `docs/tools/interact.md`, and `docs/CHANGELOG.md`.
- [x] 7. Complete `npm run verify` and device verification checks and update this plan with actual verification outcomes.

## Dependencies, risks, rollout, and cleanup

- **Runtime & toolchains**: Node >= 22, `openssl` (`/opt/homebrew/bin/openssl` or `/usr/bin/openssl`), JDK (`JAVA_HOME` or Android Studio JBR), Android SDK 36 / build-tools `36.0.0` + `adb`, Xcode `xcrun simctl` + `iphonesimulator` SDK `clang` + `codesign`.
- **Compatibility**: Opt-in env vars (`MCP_HTTP_ANDROID_DEVICE`, `MCP_HTTP_IOS_DEVICE`, `MCP_HTTP_ANDROID_PHYSICAL_READONLY`) leave default `npm run test:device` non-mutating when unset.
- **Device safety & cleanup**:
  - Android: refuse to run if `settings get global http_proxy` is already set to a non-empty value (`!= null` and `!= :0`), or if `tools.mobiledebug.httpinspectionfixture` is already installed. Restore `http_proxy` to `:0`, remove only owned `adb reverse` ports, and uninstall the fixture APK in `finally`.
  - iOS Simulator: never invoke macOS `networksetup`; refuse if fixture bundle is already installed; use a 15-minute ephemeral Proxy Root CA and delete its private key immediately on teardown instead of calling destructive `simctl keychain reset`.
- **Unavailable prerequisites**: No physical iOS device is attached; physical iOS is documented explicitly as unrun/unsupported by `simctl keychain` and `SIMCTL_CHILD_*` (owner: maintainer hardware access; equivalent check: physical-device OS constraints documented alongside read-only Android `Pixel_9_Pro` API 37 `user` check).

## Acceptance criteria to verification mapping

| Criterion | Check & target | Starting state -> action -> expected result & cleanup | Status |
| --- | --- | --- | --- |
| 1. Cross-platform HTTPS proof | `http-inspection.feasibility.test.ts` on `emulator-5554` & `iPhone 17 Pro` Sim | Fixture absent, proxy unset -> install debug fixture, configure proxy/CA, run `standard_https` `POST /api/v1/orders` -> `201`, redacted URL/headers/body, `durationMs=60` (Android) / `56` (iOS), UI shows `HTTP 201`; cleanup verified | **Pass** |
| 2. Security & trust boundaries | `http-inspection.feasibility.test.ts` + unit TLS checks | Release-like APK, Android `src="user"` on unrooted `user` image, iOS pre-keychain Proxy CA, and `pinned_https` on Android & iOS -> all fail closed with TLS/pin errors; `scutil --proxy` untouched | **Pass** |
| 3. Backend & unobserved-traffic comparison | `http-inspection.feasibility.test.ts` + `report.md` | Compare Embedded Proxy vs. Debug Instrumentation across `standard_https`, `pinned_https`, `direct_bypass`, and iOS POSIX `HTTPS_PROXY` | **Pass** |
| 4. Redaction, isolation & bounds | `test/unit/observe/http-inspection-feasibility.test.ts` | Secret query/header/body inputs, binary & >8 KB payloads, concurrent sessions, `ActionRef` -> zero raw secrets persisted, binary elided, body/ring truncated, non-causal metadata present | **Pass** |
| 5. Cleanup & repository health | `npm run verify` & device checks | Post-run `http_proxy` restored, `adb reverse` cleaned, packages uninstalled, temp dirs removed; `npm run verify` (`eslint`, `check:quality`, `check:architecture`, `tsc`, `test:unit`, `check:agent-plugin`) passes | **Pass** |
| 6. Go/no-go report & evidence | `report.md`, `evidence.json`, `docs/tools/observe.md`, `docs/tools/interact.md`, `docs/CHANGELOG.md` | Record SHA-256 fingerprints, timings, setup steps, supported matrix, and conditional go recommendation | **Pass** |

## Verification results — 2026-12-18

- `npx tsx test/unit/observe/http-inspection-feasibility.test.ts`: **PASS** (`http-inspection-feasibility unit tests passed`, runs offline in no-network sandboxes via `duplexPair()`).
- `MCP_HTTP_ANDROID_DEVICE=emulator-5554 MCP_HTTP_IOS_DEVICE=F9243BAF-62A8-4990-8A99-17F527F56FDA MCP_HTTP_ANDROID_PHYSICAL_READONLY=adb-51181FDAP0031Y-gxy7FO._adb-tls-connect._tcp MCP_HTTP_EVIDENCE_OUT=docs/specs/043-http-inspection-feasibility/evidence.json npx tsx test/device/automated/observe/http-inspection.feasibility.test.ts`: **PASS** (`androidEmulator: PASS`, `iosSimulator: PASS`, `androidPhysicalReadonly: PASS_READONLY`; physical iOS `UNRUN`).
- Default opt-out check `npx tsx test/device/automated/observe/http-inspection.feasibility.test.ts`: **PASS** (cleanly skipped when `MCP_HTTP_*` env vars are unset).
- `npm run verify`: **PASS** (`eslint`, `check:quality`, `check:architecture` over 819 edges, `tsc`, full `test:unit` suite, and `check:agent-plugin`).
- Relative Markdown link check across all 8 created/updated `.md` files: **PASS**.
- Existing `npm run test:device` observations (no `src/` files modified on this branch):
  - `compact-results.smoke.ts` (Android + iOS), `correlated-evidence.smoke.ts` (Android + iOS), `capture_screenshot.ios.smoke.ts`, `get_logs.ios.smoke.ts`, `get_ui_tree.ios.smoke.ts`: **PASS**.
  - Unrelated pre-existing host/suite failures reported separately per `docs/specs/process.md`:
    1. `automated/interact/long-press.test.ts` (`edbb9ec`): hit default `actionTimeoutMs: 5000` (`total_ms: 5021`) on `emulator-5554` when two ~2.1s Android hierarchy dumps plus an 800ms hold exceeded 5s.
    2. Legacy `*.android.smoke.ts` scripts omitting `--deviceId` rejected with `Multiple matching devices found` because both `Pixel 9 Pro` and `emulator-5554` were connected simultaneously.
    3. `automated/observe/system-trace.smoke.ts`: pre-existing shutdown cleanup count assertion (`1 !== 0`) on `emulator-5554`.

## Verification commands

```sh
npx tsx test/unit/observe/http-inspection-feasibility.test.ts
MCP_HTTP_ANDROID_DEVICE=emulator-5554 MCP_HTTP_IOS_DEVICE=F9243BAF-62A8-4990-8A99-17F527F56FDA MCP_HTTP_ANDROID_PHYSICAL_READONLY=adb-51181FDAP0031Y-gxy7FO._adb-tls-connect._tcp npx tsx test/device/automated/observe/http-inspection.feasibility.test.ts
npm run verify
npm run test:device
```
