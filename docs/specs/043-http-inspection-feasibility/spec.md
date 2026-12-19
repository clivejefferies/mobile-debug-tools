# Spec 043 — Low-friction HTTP inspection feasibility (#85)

- **Intent**: [intent.md](intent.md) (accepted by maintainer `"ok"` on 2026-12-18)
- **Source**: [clivejefferies/mobile-debug-tools#85](https://github.com/clivejefferies/mobile-debug-tools/issues/85)
- **Date**: 2026-12-18
- **Status**: Approved by maintainer reply `"ok"` in chat on 2026-12-18

## 1. Outcome and compatibility

Produce reproducible Android and iOS HTTPS inspection evidence, a reusable redaction/session-buffer unit suite, an opt-in cross-platform device assessment runner, and a go/no-go design report (`report.md` + `evidence.json`) for future `start_http_trace` / `stop_http_trace` MCP tools.

- **Zero public contract or dependency impact**: Public MCP tool definitions (`test/fixtures/contracts/tool-definitions.json`), `get_network_activity` behaviour, and `package.json` dependencies remain unchanged.
- **Offline, self-contained execution**: The prototype proxy and controlled HTTPS origin use Node 22 built-ins (`node:http`, `node:https`, `node:tls`, `node:crypto`) and local `openssl`—avoiding external runtime downloads or adding `mockttp@4.7.0` (41 direct npm dependencies) before a go/no-go decision, while comparing Node built-in TLS, `mockttp`, `mitmdump`, and debug-only app instrumentation directly in `report.md`.

## 2. Controlled HTTPS origin and disposable fixtures

Add `test/fixtures/http-inspection-app/` (`build.ts`, `MainActivity.java`, `main.m`, `README.md`), built in `os.tmpdir()` using the repository's existing JDK + Android SDK 36 (`javac`/`d8`/`aapt2`/`apksigner`) and iOS Simulator SDK (`clang` + ad-hoc `codesign`) pattern (`test/fixtures/readiness-app/`):

- **App identity & collision guard**: Use `tools.mobiledebug.httpinspectionfixture`. Refuse installation if already installed on the target device; uninstall only packages installed by the current run.
- **Controlled local HTTPS origin**: Bind `127.0.0.1:<originPort>` using an ephemeral origin certificate signed by a separate **Origin Root CA** (distinct from the **Proxy Root CA**). Endpoints:
  1. `POST /api/v1/orders?token=<secret>&orderId=42` — expects `Authorization: Bearer <secret>`, `Cookie: sid=<secret>`, and JSON body `{"item":"widget","apiKey":"<secret>","qty":2}`; delays a deterministic 40 ms and returns `201 Created` with `Set-Cookie: session=<secret>` and JSON `{"orderId":42,"access_token":"<secret>","status":"confirmed"}`.
  2. `GET /api/v1/binary` — returns `application/octet-stream` payload to verify binary body elision.
  3. `POST /api/v1/large` — returns >8 KB text payload to verify deterministic body truncation.
- **Fixture trigger modes** (selected via Android intent extras / iOS launch environment & UI labels, verified through fresh UI-tree state):
  - `standard_https`: executes the known HTTPS request via standard platform stack (`HttpsURLConnection` / `NSURLSession`).
  - `pinned_https`: verifies the **Origin Root CA / leaf SPKI SHA-256** in app code (`X509TrustManager` / `URLSessionDelegate` check) and fails closed if intercepted by the Proxy Root CA.
  - `direct_bypass`: issues a request using `Proxy.NO_PROXY` / empty `connectionProxyDictionary` to demonstrate unobserved out-of-proxy traffic.

## 3. Evaluated backends and platform matrix

### Backend A — Embedded local HTTPS MITM proxy
Listens on `127.0.0.1:<proxyPort>`, handles HTTP `CONNECT`, mints in-memory per-host leaf certificates from a short-lived (15-minute validity) ephemeral **Proxy Root CA**, terminates client TLS, forwards to the local HTTPS origin (trusting the Origin Root CA), and records structured events.

- **Android (`emulator-5554`, API 37, `ro.build.type=user`)**:
  - Routing: `adb -s <serial> reverse tcp:<proxyPort> tcp:<proxyPort>` + `adb -s <serial> shell settings put global http_proxy 127.0.0.1:<proxyPort>` (reachable via `adb reverse` on both emulators and USB/wireless physical devices).
  - Empirical trust matrix:
    1. **Release-like APK** (`android:debuggable="false"`, no `<debug-overrides>`): proxy TLS handshake must fail closed.
    2. **Debug APK with `<certificates src="user"/>` in `<debug-overrides>`**: verifies that on unrooted `ro.build.type=user` targets, `adb` cannot silently populate the user CA store and TLS fails closed with a clear manual-CA-prerequisite diagnosis.
    3. **Debug APK with `<certificates src="@raw/mcp_debug_ca"/>` in `<debug-overrides>`**: verifies zero-prompt automated HTTPS interception confined strictly to debug builds (and verifies Android ignores `<debug-overrides>` when `android:debuggable="false"`).
    4. **Pinned path (`pinned_https`)**: fails closed under proxy MITM (`tls_pin_mismatch` / handshake failure), proving pinning is never bypassed.
- **iOS Simulator (`iPhone 17 Pro`, `F9243BAF-62A8-4990-8A99-17F527F56FDA`, iOS 26.4)**:
  - Trust: `xcrun simctl keychain <udid> add-root-cert <proxyCaPem>`.
  - Routing matrix (**never** invokes `networksetup` or mutates macOS host system proxy):
    1. **POSIX env only (`SIMCTL_CHILD_HTTPS_PROXY`) with default `NSURLSession`**: verifies empirically whether Darwin `NSURLSession` ignores POSIX proxy variables when macOS `SCDynamicStore` proxy is unset.
    2. **App-scoped debug hook (`SIMCTL_CHILD_MCP_HTTP_PROXY=127.0.0.1:<proxyPort>` applied to `URLSessionConfiguration.connectionProxyDictionary` in debug mode)**: verifies per-app HTTPS MITM capture with zero macOS host blast radius.
    3. **Pinned path (`pinned_https`)**: fails closed in `URLSessionDelegate` under proxy MITM.

### Backend B — Debug-only app instrumentation
An opt-in debug wrapper in the Android and iOS fixtures emits structured JSON network records (retrieved via PID/process-scoped logs or loopback collector) without proxy routing or CA installation. Verifies capture of both `standard_https` and `pinned_https` with exact app/PID attribution, alongside its limitation on uninstrumented `direct_bypass` native calls.

### Physical-device coverage boundaries
- **Android physical (`Pixel_9_Pro`, API 37 `user`)**: Optional read-only capability check (`MCP_HTTP_ANDROID_PHYSICAL_READONLY=<serial>`) recording `ro.build.type`, SDK version, `adb reverse` availability, and existing `http_proxy` without modifying settings or installing APKs.
- **iOS physical**: Reported explicitly as unsupported by `simctl keychain` and `SIMCTL_CHILD_*` (requires manual profile install, Certificate Trust Settings toggle, and Wi-Fi proxy or debug instrumentation).

## 4. Structured capture, isolation, privacy, and cleanup

Implement a pure, unit-tested capture & redaction model (`test/device/automated/observe/http-inspection-support.ts` + unit coverage in `test/unit/observe/http-inspection-feasibility.test.ts`):

- **Redaction before persistence**: Before storing any event in memory or writing `evidence.json`, redact sensitive URL query parameters (`token`, `access_token`, `api_key`, `apikey`, `key`, `secret`, `password`, `code`, `sig`, `auth`), headers (`authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-api-key`, `x-auth-token`), and body secrets (`Bearer ...`, JWTs, JSON keys matching `token|secret|password|api_?key|authorization`) to `[REDACTED]`.
- **Bounded opt-in headers & bodies**: Omitted by default (`includeHeaders: false`, `includeBodies: false`). When enabled: max 32 headers, max 4,096 UTF-8 bytes per body with `truncated: true`, binary payloads elided (`bodyOmittedReason: 'binary_content_type'`), and bounded ring buffer (default 200 events/session) with dropped-count metadata.
- **Session/device isolation & non-causal action association**: Sessions key on `(sessionId, platform, deviceId)` with dedicated proxy ports and buffers. Events associate with an active/supplied `ActionRef` (`sessionId`, `actionId`) time window using `event_time_comparable: false` and explicit `causality_note` (`Temporal association does not prove causal ownership`), plus explicit attribution (`device_proxy_unattributed`, `app_scoped_proxy`, or `app_instrumentation`).
- **Failure recovery, timeouts & owned cleanup**:
  - Bound every subprocess (`adb`, `simctl`, `openssl`, compilers) with explicit timeouts.
  - Pre-check Android `settings get global http_proxy`; if non-empty/`!= null` and `!= :0`, abort as `BLOCKED` rather than clobbering user proxy state. Always restore `:0`, remove only the owned `adb reverse` port, uninstall the fixture APK, close servers, and delete temp directories/CA private keys in `finally`.
  - On iOS Simulator, because `simctl keychain` has no single-certificate delete (`reset` wipes the entire simulator keychain), **never** call `simctl keychain reset` on a shared simulator; instead mint a 15-minute-validity ephemeral CA and shred its private key immediately on teardown (with optional `MCP_HTTP_IOS_RESET_KEYCHAIN=1` only for dedicated disposable simulator clones).

## 5. Acceptance criteria

1. **Cross-platform HTTPS proof**: Automated opt-in runner (`MCP_HTTP_ANDROID_DEVICE`, `MCP_HTTP_IOS_DEVICE`) demonstrates known HTTPS `POST /api/v1/orders` capture (method, redacted URL, `201` status, non-zero duration, bounded opt-in headers/bodies) on `emulator-5554` and `iPhone 17 Pro` Simulator, with physical-device limits separated.
2. **Security & trust boundaries**: Release-like builds, unprovisioned `src="user"` on Android `user` builds, and certificate-pinned requests fail closed without silent trust modification, pinning bypass, or macOS `networksetup` mutation.
3. **Backend comparison**: Side-by-side empirical comparison of Embedded HTTPS Proxy vs. Debug-Only App Instrumentation (plus `mockttp` and `mitmdump` trade-offs) across first-use, repeat-use, unobserved traffic (`direct_bypass`), and attribution.
4. **Redaction, isolation & bounds**: Unit tests deterministically verify pre-persistence redaction (no raw secrets in memory/evidence), binary elision, payload/buffer truncation, concurrent session isolation, and non-causal `actionRef` metadata.
5. **Deterministic cleanup & repository health**: Post-run checks confirm Android `http_proxy` restored, owned `adb reverse` removed, fixture apps uninstalled, temp keys deleted, and `npm run verify` + existing `npm run test:device` pass without regression.
6. **Go/no-go report**: `docs/specs/043-http-inspection-feasibility/report.md` and `evidence.json` record environment/build hashes, measured setup steps, limitations, and a concrete go/no-go recommendation before proposing MCP tool schemas.
