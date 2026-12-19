# HTTP inspection fixture

[Contributing](../../../CONTRIBUTING.md) · [Documentation](../../../docs/README.md) · [Specification 043](../../../docs/specs/043-http-inspection-feasibility/spec.md)

Disposable native Android and iOS Simulator applications used by the opt-in `#85`
HTTP inspection feasibility suite (`test/device/automated/observe/http-inspection.feasibility.test.ts`).

- **App identifier**: `tools.mobiledebug.httpinspectionfixture`
- **No external internet traffic**: connects only to the local controlled HTTPS
  origin started by the test harness on `127.0.0.1` (`10.0.2.2` on Android
  emulators).
- **Modes**:
  - `standard_https` — standard `HttpsURLConnection` / `NSURLSession` `POST /api/v1/orders`
  - `pinned_https` — leaf SPKI SHA-256 verification before HTTP request transmission
  - `direct_bypass` — `Proxy.NO_PROXY` / empty `connectionProxyDictionary` out-of-proxy check
  - Opt-in debug instrumentation (`instrument` extra / `MCP_INSTRUMENT=1`) emitting `MCP_HTTP_INSTRUMENTATION <json>`
- **Android trust variants**:
  - `release_like` (`android:debuggable="false"`, verifies `<debug-overrides>` is ignored in release builds)
  - `debug_user_ca` (`android:debuggable="true"` with `<certificates src="user"/>` in `<debug-overrides>`)
  - `debug_raw_ca` (`android:debuggable="true"` with `<certificates src="@raw/mcp_debug_ca"/>` in `<debug-overrides>`)

Artifacts build in `os.tmpdir()` using Android SDK 36 / build-tools `36.0.0` +
JDK or the installed iOS Simulator SDK + Clang, refuse installation if the app
identifier is already installed on the selected target, and clean up installed
packages and temporary directories on completion.
