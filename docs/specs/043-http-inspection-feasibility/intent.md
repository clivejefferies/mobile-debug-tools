# Intent 043 — Low-friction HTTP inspection feasibility (#85)

- **Source**: [clivejefferies/mobile-debug-tools#85](https://github.com/clivejefferies/mobile-debug-tools/issues/85) (priority 7 of 13, plus maintainer architecture note on 2026-11-10)
- **Originator**: Repository maintainer (`clivejefferies` / Clive Jefferies) via GitHub issue `#85`
- **Date**: 2026-12-18
- **Status**: Intent accepted by maintainer reply `"ok"` in chat on 2026-12-18 (bounded feasibility & go/no-go assessment before proposing public MCP tool contracts)

## Problem

Existing `get_network_activity` (`src/observe/network/index.ts`) parses Android `logcat` and iOS Simulator `log show` output with regexes. It misses ordinary unlogged HTTPS traffic, strips URLs to pathnames, reports `durationMs: 0`, captures no headers or bodies, and uses module-global timestamps without device or session isolation. Meanwhile, proxy- and certificate-based HTTPS capture on Android and iOS introduces real trust, routing, host-isolation, pinning, and cleanup trade-offs that should be proven empirically before committing to permanent MCP tool contracts or runtime dependencies.

## Desired outcome and observable success criteria

Across Android and iOS targets, deliver reproducible fixture evidence and a go/no-go assessment report covering:

1. **Known HTTPS request/response on both platforms**: Demonstrate end-to-end capture on Android emulator and iOS Simulator against a controlled HTTPS origin, and distinguish emulator/simulator support from physical-device limits.
2. **Backend & setup-friction comparison**: Compare embedded HTTPS proxy interception (evaluating zero-dependency Node TLS MITM and `mockttp@4.7.0` trade-offs, alongside absent external `mitmdump` friction) against debug-only app instrumentation across first-use/repeat-use steps, dependencies, app changes, proxy routing, CA trust, and certificate pinning.
3. **Structured, redacted capture**: Prove retrieval of method, redacted URL, status, timing, error state, and bounded opt-in headers/bodies, while documenting unobserved traffic and app-attribution limits.
4. **Isolation, action association & cleanup**: Prove session/device isolation, non-causal `actionRef` association, redaction before persistence, bounded retention, and owned proxy/CA/package cleanup.
5. **Go/no-go recommendation**: Recommend an MVP backend and supported target matrix with measured friction before proposing `start_http_trace` / `stop_http_trace` schemas.

## Constraints and exclusions

- **No public MCP schema or `package.json` runtime dependency changes** in `#85`; normal MCP operations require zero proxy setup.
- **No production security weakening**: Never silently modify release TLS trust, bypass certificate pinning, mutate macOS system-wide proxy settings (`networksetup`), or overwrite an attached physical device's proxy configuration.
