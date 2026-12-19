import type {
  HttpTraceCaMode,
  HttpTraceMode,
  HttpTracePlatform,
  HttpTraceSetupGuidance
} from '../../../contracts/http-trace.js'

const ANDROID_NSC_SNIPPET = `<!-- src/debug/res/xml/network_security_config.xml (reference via android:networkSecurityConfig) -->
<network-security-config>
  <debug-overrides>
    <trust-anchors>
      <certificates src="@raw/mcp_debug_ca" />
      <certificates src="user" />
    </trust-anchors>
  </debug-overrides>
</network-security-config>`

const IOS_PROXY_SNIPPET = `#if DEBUG
if let raw = ProcessInfo.processInfo.environment["MCP_HTTP_PROXY"] {
  let parts = raw.split(separator: ":")
  if parts.count == 2, let port = Int(parts[1]) {
    let host = String(parts[0])
    config.connectionProxyDictionary = [
      "HTTPEnable": 1, "HTTPProxy": host, "HTTPPort": port,
      "HTTPSEnable": 1, "HTTPSProxy": host, "HTTPSPort": port
    ]
  }
}
#endif`

const ANDROID_INSTRUMENTATION_SNIPPET = `// Android debug build (tag MUST be "MCPHttp" at INFO level; omit or redact secrets BEFORE logging):
Log.i("MCPHttp", "MCP_HTTP_INSTRUMENTATION " + jsonPayload)`

const IOS_INSTRUMENTATION_SNIPPET = `// iOS Simulator debug build (include appId in subsystem or JSON payload; omit or redact secrets BEFORE logging):
NSLog(@"MCP_HTTP_INSTRUMENTATION %@", jsonPayload)`

export function buildSetupGuidance(
  platform: HttpTracePlatform,
  mode: HttpTraceMode,
  caCertPath?: string | null,
  proxyPort?: number | null,
  caMode?: HttpTraceCaMode
): HttpTraceSetupGuidance {
  if (mode === 'instrumentation') {
    return {
      summary: 'No proxy or CA required. Emit MCP_HTTP_INSTRUMENTATION JSON lines from debug builds (omit/redact secrets before writing to OS logs).',
      required_steps: platform === 'android'
        ? [
            'Log at INFO level under tag "MCPHttp": Log.i("MCPHttp", "MCP_HTTP_INSTRUMENTATION " + json) with matching "appId".',
            'Omit or redact credentials before logging because Android logcat stores lines before the MCP server reads them.'
          ]
        : [
            'Emit NSLog/os_log lines containing "MCP_HTTP_INSTRUMENTATION " with JSON including `"appId"` matching the target bundle ID.',
            'Omit or redact credentials before logging because iOS Unified Logging stores lines before the MCP server reads them.'
          ],
      snippets: platform === 'android'
        ? { android_instrumentation: ANDROID_INSTRUMENTATION_SNIPPET }
        : { ios_instrumentation: IOS_INSTRUMENTATION_SNIPPET }
    }
  }
  const effectiveCaMode: HttpTraceCaMode = caMode ?? (platform === 'android' ? 'persistent' : 'ephemeral')
  if (platform === 'android') {
    if (effectiveCaMode === 'persistent') {
      return {
        summary: 'Android global http_proxy and adb reverse are active using the reusable local dev CA (preserved across sessions; pass rotateCa: true to regenerate, then re-copy/reinstall the new root CA). Release builds ignore debug-overrides.',
        required_steps: [
          caCertPath
            ? `Once per root CA: copy ${caCertPath} to src/debug/res/raw/mcp_debug_ca.pem with <debug-overrides> in network_security_config.xml and rebuild the debug APK (or install the CA in Android Settings for <certificates src="user"/>). Repeat after rotateCa: true or automatic root replacement.`
            : 'Once per root CA: configure <debug-overrides> in src/debug/res/xml/network_security_config.xml to trust @raw/mcp_debug_ca (or user CAs) using the reusable local dev CA; repeat after root rotation or replacement.',
          'If the target app was already running before start_http_trace, restart it (e.g. restart_app) so existing HTTP connection pools pick up the new http_proxy.',
          'Exercise the flow, call get_http_trace, and finish with stop_http_trace (check cleanup.warnings if ADB disconnects).'
        ],
        snippets: { android_network_security_config: ANDROID_NSC_SNIPPET }
      }
    }
    return {
      summary: 'Android global http_proxy and adb reverse are active. This session uses a 15-minute ephemeral CA shredded on stop_http_trace; release builds ignore debug-overrides.',
      required_steps: [
        caCertPath
          ? `Copy this session's CA (${caCertPath}) to src/debug/res/raw/mcp_debug_ca.pem and rebuild the debug APK, or install this session's CA in Android Settings for <certificates src="user"/>.`
          : 'Configure <debug-overrides> in src/debug/res/xml/network_security_config.xml to trust @raw/mcp_debug_ca (or user CAs) for each new trace session CA.',
        'If the target app was already running before start_http_trace, restart it (e.g. restart_app) so existing HTTP connection pools pick up the new http_proxy.',
        'Exercise the flow, call get_http_trace, and finish with stop_http_trace (check cleanup.warnings if ADB disconnects).'
      ],
      snippets: { android_network_security_config: ANDROID_NSC_SNIPPET }
    }
  }
  return {
    summary: effectiveCaMode === 'persistent'
      ? `iOS Simulator keychain trusts the reusable local dev CA. macOS system proxy is untouched; pass SIMCTL_CHILD_MCP_HTTP_PROXY=127.0.0.1:${proxyPort ?? '<port>'} at app launch.`
      : `iOS Simulator keychain trusts this session's 15-minute ephemeral CA. macOS system proxy is untouched; pass SIMCTL_CHILD_MCP_HTTP_PROXY=127.0.0.1:${proxyPort ?? '<port>'} at app launch.`,
    required_steps: [
      'Ensure debug builds read MCP_HTTP_PROXY into URLSessionConfiguration.connectionProxyDictionary.',
      'Launch the app with SIMCTL_CHILD_MCP_HTTP_PROXY set, exercise the flow, then call get_http_trace and stop_http_trace.'
    ],
    snippets: { ios_debug_proxy_hook: IOS_PROXY_SNIPPET }
  }
}

export function buildTraceLimitations(
  platform: HttpTracePlatform,
  mode: HttpTraceMode,
  caMode?: HttpTraceCaMode
): string[] {
  if (mode === 'instrumentation') {
    return [
      'Captures only requests emitted by the instrumented HTTP client.',
      'OS logs receive instrumentation lines before server-side redaction; omit or redact secrets in app code before logging.',
      'Uninstrumented third-party native SDK calls are unobserved.'
    ]
  }
  const effectiveCaMode: HttpTraceCaMode = caMode ?? (platform === 'android' ? 'persistent' : 'ephemeral')
  if (platform === 'android') {
    return [
      'Device-wide proxy attribution is unattributed (appId/pid are null).',
      'Android libcore bypasses http_proxy for localhost/127.* and Proxy.NO_PROXY requests; apps already running before start_http_trace must be restarted to pick up http_proxy.',
      'Certificate-pinned and release (debuggable=false) builds fail closed under proxy MITM.',
      ...(effectiveCaMode === 'persistent'
        ? ['Persistent local dev CA (~/.mobile-debug-mcp/dev-ca) is preserved across sessions; pass rotateCa: true to shred and regenerate it.']
        : [])
    ]
  }
  return [
    'macOS host system proxy (networksetup) is intentionally untouched; apps need the #if DEBUG MCP_HTTP_PROXY hook.',
    'Empty connectionProxyDictionary and certificate-pinned requests fail closed or bypass the proxy.',
    effectiveCaMode === 'persistent'
      ? 'Persistent local dev CA is preserved on stop_http_trace; simctl keychain reset is never run automatically.'
      : 'Ephemeral CA private keys are shredded on stop_http_trace; simctl keychain reset is never run automatically.'
  ]
}
