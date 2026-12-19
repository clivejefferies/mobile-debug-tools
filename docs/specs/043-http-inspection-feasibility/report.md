# Low-friction HTTP inspection feasibility assessment — issue #85

- **Date**: 2026-12-18
- **Source**: [issue #85](https://github.com/clivejefferies/mobile-debug-tools/issues/85)
- **Scope**: [accepted intent](intent.md) · [accepted specification](spec.md) · [implementation plan](plan.md)
- **Artifacts**: [checked-in evidence](evidence.json) · [disposable cross-platform fixture](../../../test/fixtures/http-inspection-app/README.md) · [automated unit suite](../../../test/unit/observe/http-inspection-feasibility.test.ts) · [opt-in device runner](../../../test/device/automated/observe/http-inspection.feasibility.test.ts)

## 1. Method, environment, and evidence boundaries

The assessment compares **Backend A (Embedded in-process Node HTTPS `CONNECT` MITM proxy)** against **Backend B (Debug-only app instrumentation)** using a controlled local HTTPS origin (`127.0.0.1:<ephemeralPort>`, signed by a separate Origin Root CA) and disposable native Android (`HttpsURLConnection`) and iOS Simulator (`NSURLSession`) fixtures (`tools.mobiledebug.httpinspectionfixture`). No external internet endpoints were contacted, no public MCP schemas or `package.json` dependencies were modified, and macOS system-wide proxy settings (`networksetup` / `scutil --proxy`) remained untouched.

Assessed environment (`2026-12-18T23:14:15Z`):

- **Host**: macOS Darwin `27.2.0` (`arm64`), Node `v23.11.0`, OpenSSL `3.6.2`, Android SDK 36 / build-tools `36.0.0`, `adb` `37.0.3`, Xcode `iphonesimulator` SDK.
- **Android Emulator**: `emulator-5554` (`sdk_gphone16k_arm64`, Android `17` / API `37`, `ro.build.type=user`).
- **iOS Simulator**: `F9243BAF-62A8-4990-8A99-17F527F56FDA` (`iPhone 17 Pro`, runtime `iOS-26-4`).
- **Android Physical (read-only probe)**: `adb-51181FDAP0031Y-gxy7FO._adb-tls-connect._tcp` (`Pixel 9 Pro`, Android `17` / API `37`, `ro.build.type=user`, non-root shell `uid=2000`, `http_proxy=null`, zero state mutated).
- **iOS Physical**: **UNRUN** — no physical iOS device attached; `xcrun simctl keychain` and `SIMCTL_CHILD_*` apply only to iOS Simulators.
- **Fingerprints (SHA-256)**:
  - `dist/server.js`: `fd9d570d8faa6af316f0e6421779baab4081cf7ed02f2e7ad554132ff0aeff82`
  - `MainActivity.java`: `684eb42755a02868c25e236837ef68239441be34dd9a0072e8577006e7a27eb7`
  - `main.m`: `a7dffc581e493ab94d3750766b91ba892f65dca27d159235f3aeaff23f942ca7`
  - Built iOS binary (`HttpInspection`): `623c88031f8b003f8e0925c46ba34177f9fbd8dc249f96888777d6098b113dfd`
  - Ephemeral Android APKs: `release_like` `36b5602b...`, `debug_user_ca` `f6587360...`, `debug_raw_ca` `2d081e49...` (full hashes in [evidence.json](evidence.json)).

## 2. Empirical platform results

| Platform & scenario | Observed UI / runtime outcome | Proxy / instrumentation capture & security evidence |
| --- | --- | --- |
| **Android A1**: `release_like` (`debuggable=false`, `<debug-overrides>` present in XML) under MITM proxy | `STATUS ERROR SSLHandshakeException a1_release` | **PASS (fails closed)**: Android OS ignores `<debug-overrides>` when `android:debuggable="false"`; proxy records `tls_handshake_failed` and zero HTTP payload leakage. |
| **Android A2**: `debug_user_ca` (`debuggable=true`, `<certificates src="user"/>`) on API 37 `user` emulator | `STATUS ERROR SSLHandshakeException a2_userca` | **PASS (fails closed)**: On unrooted `ro.build.type=user` images (both Google Play emulators and `Pixel 9 Pro`), `adb` cannot silently install a user CA; manual Android Settings UI install is required. |
| **Android A3.1**: `debug_raw_ca` (`<certificates src="@raw/mcp_debug_ca"/>`) + MCP `tap_element` | `STATUS HTTP 201 a3_tap` | **PASS**: Zero-prompt HTTPS capture (`POST https://10.0.2.2:<port>/api/v1/orders?token=[REDACTED]&orderId=42`, `201`, `durationMs=60`, headers/JSON bodies redacted before persistence, associated with `actionId` `375c9c15-...`). |
| **Android A3.2**: `pinned_https` (SPKI SHA-256 verified in `HostnameVerifier`) under MITM proxy | `STATUS ERROR SSLPeerUnverifiedException a3_pinned` | **PASS (fails closed)**: Aborted during TLS handshake before transmitting HTTP `POST` headers or body. |
| **Android A3.3**: `direct_bypass` (`Proxy.NO_PROXY`) under MITM proxy | `STATUS HTTP 201 a3_bypass` | **PASS**: Reached origin directly; unobserved by device proxy (documented visibility boundary). |
| **Android A4**: Backend B debug instrumentation (`http_proxy=:0`, standard + pinned) | `STATUS HTTP 201 a4_instr_pin` | **PASS**: Both standard and SPKI-pinned requests succeeded (`201`) without proxy/CA changes and emitted `pid=8503`, `appId`, timing, and redacted payloads. |
| **iOS I1**: App-scoped proxy before `simctl keychain add-root-cert` | `STATUS ERROR NSURLError_-1200 i1_untrusted` | **PASS (fails closed)**: Default Simulator TLS evaluation rejects untrusted Proxy Root CA. |
| **iOS I2**: Trusted Proxy CA + POSIX `SIMCTL_CHILD_HTTPS_PROXY` only | `STATUS ERROR NSURLError_-1003 i2_posix` | **PASS**: Zero proxy hits; confirms Darwin `NSURLSession` ignores POSIX `HTTP_PROXY`/`HTTPS_PROXY` env vars when `connectionProxyDictionary` and macOS `SCDynamicStore` are unset. |
| **iOS I3**: Trusted Proxy CA + app-scoped `connectionProxyDictionary` + MCP `start_app` | `STATUS HTTP 201 i3_start_app` | **PASS**: Captured `POST https://origin.mobiledebug.test:<port>/api/v1/orders?token=[REDACTED]&orderId=42` (`201`, `durationMs=56`, redacted headers/bodies, linked to `actionId` `2fd0f185-...`); `scutil --proxy` confirmed macOS host proxy was unchanged. |
| **iOS I4**: `pinned_https` (`URLSessionDelegate` SPKI SHA-256 pin) under MITM proxy | `STATUS ERROR PIN_MISMATCH i4_pinned` | **PASS (fails closed)**: Challenge cancelled during `NSURLAuthenticationMethodServerTrust` before HTTP transmission. |
| **iOS I5**: `direct_bypass` (`connectionProxyDictionary = @{}`) under MITM proxy | `STATUS HTTP 201 i5_bypass` | **PASS**: Reached origin directly; unobserved by proxy. |
| **iOS I6**: Backend B debug instrumentation (proxy OFF, standard + pinned) | `STATUS HTTP 201 i6_instr_pin` | **PASS**: Both standard and pinned requests succeeded (`201`) with `pid=45669` and `appId`; `NSLog` lines were also visible unredacted (`containsPrivateRedaction: false`) in `simctl spawn log show` on iOS 26.4. |

### Additional runtime observations
- **Baseline `get_network_activity` gap**: When the fixture performed silent HTTPS calls (`instrument=false`), existing `get_network_activity` missed the real `POST /api/v1/orders` response/timing/payload while returning **8** (Android) and **5** (iOS) unattributed background OS log lines matching slash-path heuristics.
- **Host iOS 26.4 HID note**: `idb ui tap` on this host returned `SimulatorKit is required for HID interactions`, so iOS MCP action correlation used `start_app` (matching `correlated-evidence.smoke.ts`), while Android used `tap_element`.
- **Android loopback proxy bypass**: Android `libcore` defaults `http.nonProxyHosts` to `localhost|127.*|[::1]`. Loopback URLs (`127.0.0.1`) bypass `settings put global http_proxy` automatically, whereas non-127 hosts (`10.0.2.2` and remote domains) traverse `adb reverse` + `127.0.0.1:<proxyPort>`.
- **iOS Simulator keychain cleanup**: `xcrun simctl keychain` supports `add-root-cert` and full-keychain `reset` (which destructively wipes all simulator keychain items), with no single-cert removal subcommand. Minting a **15-minute-validity ephemeral Proxy Root CA** and shredding its private key immediately on teardown bounds residual trust without wiping developer simulator keychains.

## 3. Four-way backend comparison

| Dimension | Embedded Node TLS MITM Proxy (`node:http`/`node:tls` + `openssl`) | Embedded `mockttp@4.7.0` MITM Proxy | External `mitmdump` CLI | Debug-Only App Instrumentation (`OkHttp` / `URLProtocol` log sink) |
| --- | --- | --- | --- | --- |
| **Host dependencies** | **0 npm packages**; uses Node 22 built-ins + system `openssl` | **41 direct npm dependencies** (`graphql`, `lodash`, `ws`, `@peculiar/x509`, etc.) | External Python / Homebrew install (`mitmdump` absent on assessed host) + IPC parser | **0 host dependencies**; reuses `adb logcat --pid` / `simctl log` |
| **Protocol coverage** | HTTP/1.1 + HTTPS `CONNECT` | HTTP/1.1, HTTP/2, WebSockets, GraphQL helpers | HTTP/1.1, HTTP/2, WebSockets, HTTP/3 | Whatever the instrumented app HTTP client executes (HTTP/1.1, HTTP/2, HTTP/3) |
| **First-use app / device steps (Android)** | Add `@raw/mcp_debug_ca` to `<debug-overrides>` (0 device UI steps on `user` builds), **or** `<certificates src="user"/>` + 1 manual Settings CA install | Identical to Embedded Node TLS Proxy | Identical to Embedded Node TLS Proxy, plus installing `mitmproxy` on host | Add ~25-line debug `Interceptor` emitting `MCP_HTTP_INSTRUMENTATION` JSON |
| **First-use app / device steps (iOS Simulator)** | Automatic `simctl keychain add-root-cert` + ~10-line `#if DEBUG` `connectionProxyDictionary` env reader (`MCP_HTTP_PROXY`) to avoid macOS host-wide `networksetup` proxy | Identical to Embedded Node TLS Proxy | Identical to Embedded Node TLS Proxy | Add ~30-line `#if DEBUG` `URLProtocol` / `URLSession` logger |
| **Repeat-use friction** | Fully automatic (`adb reverse` + `http_proxy`; `simctl keychain` + launch env) | Fully automatic | Automatic once installed | Fully automatic (zero proxy or CA state) |
| **Physical-device support** | **Android**: works via `adb reverse` + `@raw/mcp_debug_ca` (or manual user CA). **iOS**: manual Wi-Fi proxy + profile + Trust Settings toggle | Identical to Embedded Node TLS Proxy | Identical to Embedded Node TLS Proxy | **Android**: works out of the box via `adb logcat --pid`. **iOS**: requires physical-device log stream support |
| **Certificate pinning** | Fails closed unless app debug build exempts/adds debug pin | Fails closed unless app debug build exempts/adds debug pin | Fails closed unless app debug build exempts/adds debug pin | **Works with production pinning active** |
| **App attribution** | Device-wide on Android (`device_proxy_unattributed`); app-scoped on iOS via `MCP_HTTP_PROXY` | Same as Embedded Node TLS Proxy | Same as Embedded Node TLS Proxy | **Exact `pid` + `appId` attribution** |
| **Unobserved traffic** | Direct sockets, `Proxy.NO_PROXY`, Android `127.*`/`localhost`, custom `connectionProxyDictionary`, non-HTTP protocols | Same mobile OS bypasses (adds HTTP/2 & WS over `CONNECT`) | Same mobile OS bypasses | Uninstrumented third-party native SDKs / raw `URLSession` instances not registering the interceptor |

## 4. Go / no-go recommendation and MVP matrix

### Decisions
1. **NO-GO on `mitmdump`**: Adds external Python/CLI installation and IPC failure modes while solving zero mobile OS trust or routing constraints.
2. **NO-GO on mutating macOS system proxy (`networksetup`) for iOS Simulator**: Routing all host macOS traffic through an MCP debug proxy intercepts IDE/agent LLM calls, risks admin-prompt blocks, and hazards host connectivity on crash.
3. **NO-GO on claiming zero-code interception of unmodified apps on unrooted Android `user` images or iOS**: Modern Android (`ro.build.type=user`, API 24–37) and Darwin `NSURLSession` intentionally block silent external MITM without explicit debug configuration.
4. **CONDITIONAL GO for an opt-in, session-scoped HTTP trace capability** (to be specified separately under `docs/specs/process.md` before adding public MCP tools):
   - **Shared session, redaction, and correlation core**: Use the proven pre-persistence redaction rules, opt-in bounded headers/bodies (4 KB preview cap, binary elision, 200-event ring buffer), `(sessionId, platform, deviceId)` conflict guard, and non-causal `ActionRef` window association (`event_time_comparable: false`).
   - **Backend choice**: Start MVP with the **zero-dependency Node `node:http`/`node:tls` MITM proxy** (preserving `mobile-debug-mcp`'s 4-dependency footprint) plus **structured `MCP_HTTP_INSTRUMENTATION` log ingestion** into the same capture session model. Revisit `mockttp` only if empirical app usage shows HTTP/2-only mobile clients that refuse ALPN fallback to HTTP/1.1.
   - **Android preparation**: Manage `adb reverse` + `settings put global http_proxy 127.0.0.1:<port>` (blocking if a user proxy is already active and restoring `:0` on stop/exit), export a stable local debug CA path for `<debug-overrides>` (`@raw/mcp_debug_ca` or one-time user-CA install), and run an immediate HTTPS readiness probe that reports `MANUAL_CA_TRUST_REQUIRED` or `PINNING_DETECTED` cleanly when handshakes fail.
   - **iOS Simulator preparation**: Use `simctl keychain add-root-cert` with a **short-lived ephemeral CA (shredding private keys on `stop_http_trace` / server exit; never running `simctl keychain reset` by default)** paired with a documented `#if DEBUG` `MCP_HTTP_PROXY` `connectionProxyDictionary` snippet (or `MCP_HTTP_INSTRUMENTATION` logger for pinned apps).

### Recommended MVP supported matrix

| Target | Proxy MITM (`start_http_trace` proxy mode) | Debug Instrumentation (`MCP_HTTP_INSTRUMENTATION` mode) |
| --- | --- | --- |
| **Android Emulator (`user` & `userdebug`)** | **Supported** (with debug NSC `@raw/mcp_debug_ca` or one-time user CA) | **Supported** (including certificate-pinned apps) |
| **Android Physical Device (USB / wireless ADB)** | **Supported** via `adb reverse` + debug NSC (never overwrite pre-existing `http_proxy`) | **Supported** via `adb logcat --pid` |
| **iOS Simulator** | **Supported** with `#if DEBUG` `MCP_HTTP_PROXY` `connectionProxyDictionary` + ephemeral keychain CA | **Supported** via `NSLog` / debug log stream |
| **iOS Physical Device** | **Out of MVP scope** (`UNSUPPORTED_PLATFORM`: no `simctl keychain` or `adb reverse` equivalent) | **Deferred** until physical iOS log streaming is supported |
