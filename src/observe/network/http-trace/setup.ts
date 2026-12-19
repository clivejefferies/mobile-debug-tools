import type {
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

const INSTRUMENTATION_SNIPPET = `// Emit one JSON line per HTTP call in debug builds (no proxy or CA required):
// MCP_HTTP_INSTRUMENTATION {"method":"POST","url":"https://...","statusCode":201,"startedAtMs":0,"completedAtMs":50,"appId":"<bundleId>","pid":1234}`

export function buildSetupGuidance(
  platform: HttpTracePlatform,
  mode: HttpTraceMode,
  caCertPath?: string | null,
  proxyPort?: number | null
): HttpTraceSetupGuidance {
  if (mode === 'instrumentation') {
    return {
      summary: 'No proxy or CA required. Emit MCP_HTTP_INSTRUMENTATION JSON lines from debug builds.',
      required_steps: [
        'Add a debug-only HTTP interceptor/URLProtocol emitting MCP_HTTP_INSTRUMENTATION <json> lines.',
        'Launch the target app and exercise the flow, then call get_http_trace and stop_http_trace.'
      ],
      snippets: { instrumentation: INSTRUMENTATION_SNIPPET }
    }
  }
  if (platform === 'android') {
    return {
      summary: 'Android global http_proxy and adb reverse are active. Release builds ignore debug-overrides.',
      required_steps: [
        caCertPath
          ? `Copy ${caCertPath} to src/debug/res/raw/mcp_debug_ca.pem (or trust user CAs in debug-overrides and install once in Settings).`
          : 'Configure <debug-overrides> in src/debug/res/xml/network_security_config.xml to trust @raw/mcp_debug_ca or user CAs.',
        'Rebuild/install the debug APK, exercise the flow, then call get_http_trace and stop_http_trace.'
      ],
      snippets: { android_network_security_config: ANDROID_NSC_SNIPPET }
    }
  }
  return {
    summary: `iOS Simulator keychain trusts the ephemeral CA. macOS system proxy is untouched; pass SIMCTL_CHILD_MCP_HTTP_PROXY=127.0.0.1:${proxyPort ?? '<port>'} at app launch.`,
    required_steps: [
      'Ensure debug builds read MCP_HTTP_PROXY into URLSessionConfiguration.connectionProxyDictionary.',
      'Launch the app with SIMCTL_CHILD_MCP_HTTP_PROXY set, exercise the flow, then call get_http_trace and stop_http_trace.'
    ],
    snippets: { ios_debug_proxy_hook: IOS_PROXY_SNIPPET }
  }
}

export function buildTraceLimitations(platform: HttpTracePlatform, mode: HttpTraceMode): string[] {
  if (mode === 'instrumentation') {
    return [
      'Captures only requests emitted by the instrumented HTTP client.',
      'Uninstrumented third-party native SDK calls are unobserved.'
    ]
  }
  if (platform === 'android') {
    return [
      'Device-wide proxy attribution is unattributed (appId/pid are null).',
      'Android libcore bypasses http_proxy for localhost/127.* and Proxy.NO_PROXY requests.',
      'Certificate-pinned and release (debuggable=false) builds fail closed under proxy MITM.'
    ]
  }
  return [
    'macOS host system proxy (networksetup) is intentionally untouched; apps need the #if DEBUG MCP_HTTP_PROXY hook.',
    'Empty connectionProxyDictionary and certificate-pinned requests fail closed or bypass the proxy.',
    'Ephemeral CA private keys are shredded on stop_http_trace; simctl keychain reset is never run automatically.'
  ]
}
