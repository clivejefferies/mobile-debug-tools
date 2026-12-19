import type { Tool } from '@modelcontextprotocol/sdk/types.js'

export const observeTools: Tool[] = [
{
    name: 'get_logs',
    description: 'Get recent logs from Android or iOS simulator. Returns device metadata and structured logs suitable for AI consumption.',
    inputSchema: {
      type: 'object',
      properties: {
        platform: {
          type: 'string',
          enum: ['android', 'ios']
        },
        appId: {
          type: 'string',
          description: 'Filter by Android package name or iOS bundle id'
        },
        deviceId: {
          type: 'string',
          description: 'Device UDID (iOS) or Serial (Android). Defaults to booted/connected.'
        },
        pid: { type: 'number', description: 'Filter by process id' },
        tag: { type: 'string', description: 'Filter by tag (Android) or subsystem/category (iOS)' },
        level: { type: 'string', description: 'Log level filter (VERBOSE, DEBUG, INFO, WARN, ERROR)' },
        contains: { type: 'string', description: 'Substring to match in log message' },
        since_seconds: { type: 'number', description: 'Only return logs from the last N seconds' },
        limit: { type: 'number', description: 'Override default number of returned lines' },
        lines: {
          type: 'number',
          description: 'Legacy - number of log lines (android only)'
        },
        diagnosticMode: {
          type: 'boolean',
          description: 'Opt-in structured diagnostic signal view with deterministic classification, noise summary, provenance, and redaction'
        },
        includeCategories: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['crash', 'app_error', 'system_error', 'timeout', 'background_noise', 'unknown']
          },
          description: 'Diagnostic categories to include in signals when diagnosticMode is true'
        },
        maxDiagnosticEntries: {
          type: 'number',
          description: 'Maximum number of diagnostic signal entries to return when diagnosticMode is true (1..200, default 50)'
        }
      },
      required: ['platform']
    }
  },
{
    name: 'capture_screenshot',
    description: 'Capture a screenshot from an Android device or iOS simulator. Returns device metadata and the screenshot image.',
    inputSchema: {
      type: 'object',
      properties: {
        platform: {
          type: 'string',
          enum: ['android', 'ios']
        },
        deviceId: {
          type: 'string',
          description: 'Device UDID (iOS) or Serial (Android). Defaults to booted/connected.'
        }
      },
      required: ['platform']
    }
  },
{
    name: 'capture_debug_snapshot',
    description: 'Capture a complete debug snapshot (raw observation layer plus optional derived semantic layer). Returns structured JSON with snapshot_revision, captured_at_ms, snapshot_delta, and loading_state when detectable.',
    inputSchema: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Optional reason for snapshot' },
        includeLogs: { type: 'boolean', description: 'Whether to include logs', default: true },
        includeScreenshot: { type: 'boolean', description: 'Whether to collect screenshot bytes', default: true },
        logLines: { type: 'number', description: 'Maximum number of log lines to include', default: 200 },
        platform: { type: 'string', enum: ['android', 'ios'], description: 'Optional platform override' },
        appId: { type: 'string', description: 'Optional appId to scope logs (package/bundle id)' },
        deviceId: { type: 'string', description: 'Optional device serial/udid' },
        sessionId: { type: 'string', description: 'Optional log stream session id to prefer' }
      }
    }
  },
{
    name: 'start_log_stream',
    description: 'Start streaming logs for a target application on Android or iOS. For Android this uses adb logcat --pid=<pid>; for iOS it streams `xcrun simctl spawn <device> log stream` with a predicate.',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', enum: ['android', 'ios'], default: 'android' },
        packageName: { type: 'string', description: 'Android package name or iOS bundle id' },
        level: { type: 'string', enum: ['error', 'warn', 'info', 'debug'], default: 'error' },
        deviceId: { type: 'string', description: 'Device Serial (Android) or UDID (iOS). Defaults to connected/booted device.' },
        sessionId: { type: 'string', description: 'Session identifier for the log stream' }
      },
      required: ['packageName']
    }
  },
{
    name: 'read_log_stream',
    description: 'Read accumulated log stream entries for the active session.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' }
      }
    }
  },
{
    name: 'stop_log_stream',
    description: 'Stop an active log stream for the session.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' }
      }
    }
  },
{
    name: 'get_ui_tree',
    description: 'Get the current UI hierarchy from an Android device or iOS simulator. Returns a structured JSON representation of the screen content with snapshot metadata and incremental delta signals when available.',
    inputSchema: {
      type: 'object',
      properties: {
        platform: {
          type: 'string',
          enum: ['android', 'ios'],
          description: 'Platform to get UI tree for'
        },
        deviceId: {
          type: 'string',
          description: 'Device Serial (Android) or UDID (iOS). Defaults to connected/booted device.'
        },
        responseMode: { type: 'string', enum: ['compact', 'debug'], default: 'debug' },
        sinceSnapshotRevision: { type: 'number', minimum: 1 }
      },
      required: ['platform']
    }
  },
{
    name: 'get_current_screen',
    description: 'Get the currently visible activity on an Android device. Returns package and activity name.',
    inputSchema: {
      type: 'object',
      properties: {
        deviceId: {
          type: 'string',
          description: 'Device Serial (Android). Defaults to connected/booted device.'
        }
      }
    }
  },
{
    name: 'get_screen_fingerprint',
    description: 'Generate a stable fingerprint representing the current visible screen (activity + visible UI elements).',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', enum: ['android', 'ios'], description: 'Optional platform override (android|ios)' },
        deviceId: { type: 'string', description: 'Optional device id/udid to target' }
      }
    }
  },
{
    name: 'start_http_trace',
    description: 'Start an opt-in, session-scoped HTTPS inspection trace on Android or iOS Simulator. Mode "proxy" runs a local Node TLS CONNECT MITM proxy (defaulting to a reusable local dev CA on Android for one-time debug setup and a 15-minute ephemeral CA on iOS Simulator; never modifies macOS system proxy or overwrites an existing Android http_proxy). On Android, restart already-running apps after start_http_trace so existing connection pools pick up http_proxy. Mode "instrumentation" ingests MCP_HTTP_INSTRUMENTATION JSON log lines for certificate-pinned apps and physical Android devices.',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', enum: ['android', 'ios'], description: 'Target platform' },
        mode: { type: 'string', enum: ['proxy', 'instrumentation'], default: 'proxy', description: 'Capture mode: local proxy MITM or app debug instrumentation logs' },
        caMode: { type: 'string', enum: ['ephemeral', 'persistent'], description: 'CA lifecycle for proxy mode (defaults to "persistent" on Android for one-time debug setup and "ephemeral" on iOS Simulator)' },
        rotateCa: { type: 'boolean', default: false, description: 'Shred and regenerate the persistent local dev CA before starting (only valid with mode="proxy" and caMode="persistent")' },
        restartApp: { type: 'boolean', default: false, description: 'Restart appId immediately after starting the trace so existing HTTP connection pools pick up the proxy (requires appId)' },
        deviceId: { type: 'string', description: 'Device Serial (Android) or UDID (iOS Simulator). Defaults to connected/booted device.' },
        appId: { type: 'string', description: 'Android package name or iOS bundle ID (required when mode is "instrumentation" or restartApp is true)' },
        sessionId: { type: 'string', description: 'Optional explicit trace session identifier' },
        includeHeaders: { type: 'boolean', default: false, description: 'Include redacted HTTP headers (default false)' },
        includeBodies: { type: 'boolean', default: false, description: 'Include redacted, bounded HTTP body previews (default false)' },
        includeHosts: { type: 'array', items: { type: 'string' }, description: 'Optional hostname allowlist (exact or subdomain suffix match, up to 50 entries) applied before ring-buffer storage' },
        excludeHosts: { type: 'array', items: { type: 'string' }, description: 'Optional hostname blocklist (exact or subdomain suffix match, up to 50 entries) applied before ring-buffer storage' },
        maxEvents: { type: 'integer', minimum: 1, maximum: 500, default: 200, description: 'Maximum retained events in ring buffer (1..500, default 200)' },
        maxBodyBytes: { type: 'integer', minimum: 256, maximum: 16384, default: 4096, description: 'Maximum UTF-8 body preview bytes (256..16384, default 4096)' },
        maxHeaders: { type: 'integer', minimum: 1, maximum: 64, default: 32, description: 'Maximum headers captured per message (1..64, default 32)' }
      },
      required: ['platform']
    }
  },
{
    name: 'get_http_trace',
    description: 'Read redacted HTTP/HTTPS events captured by an active or stopped start_http_trace session, with optional filtering and non-causal actionRef metadata.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Trace session ID (trace_id returned by start_http_trace)' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Return up to the newest N matching events' },
        urlContains: { type: 'string', description: 'Case-insensitive substring filter applied to redacted URLs' },
        method: { type: 'string', description: 'HTTP method filter (e.g. GET, POST)' },
        statusClass: { type: 'string', enum: ['2xx', '3xx', '4xx', '5xx', 'error'], description: 'Filter by HTTP status class or transport/TLS error' },
        includeHosts: { type: 'array', items: { type: 'string' }, description: 'Optional hostname allowlist (exact or subdomain suffix match) applied to returned events' },
        excludeHosts: { type: 'array', items: { type: 'string' }, description: 'Optional hostname blocklist (exact or subdomain suffix match) applied to returned events' },
        waitForMs: { type: 'integer', minimum: 0, maximum: 30000, default: 0, description: 'Optional bounded wait (0..30000 ms) for at least one matching event on an active trace before returning' },
        eventId: { type: 'string', description: 'Fetch a single captured event by id with its full captured headers/bodies' },
        summaryOnly: { type: 'boolean', default: false, description: 'Return lightweight event summaries (omitting headers and bodies while preserving byte lengths; ignored when eventId is set)' }
      },
      required: ['sessionId']
    }
  },
{
    name: 'stop_http_trace',
    description: 'Stop an active HTTP trace session, close sockets, restore Android http_proxy to :0, remove owned adb reverse rules, clean up per-session leaf cert files, and shred ephemeral CA private keys (persistent local dev CAs are preserved for reuse).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Trace session ID (trace_id returned by start_http_trace)' }
      },
      required: ['sessionId']
    }
  }
]
