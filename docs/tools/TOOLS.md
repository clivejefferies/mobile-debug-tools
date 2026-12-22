# Tool reference

[Documentation](../README.md)

Use the guides below when you need a tool contract or a specific workflow.

## Reference guides

- [App management](manage.md) — build, install, launch, restart, and device management.
- [Observation](observe.md) — screenshots, logs, UI trees, fingerprints, debug snapshots, app readiness, and session-scoped HTTP traces (`start_http_trace` / `get_http_trace` / `stop_http_trace`).
- [Interaction](interact.md) — UI resolution, actions, waits, and deterministic verification.
- [Environment diagnostics](system.md) — toolchain discovery and health checks.
- [Compact interaction results](compact-interactions.md) — output budgets and read-only diagnostics lookup.
- [Evidence correlation](correlated-evidence.md) — action references, capture timing, and freshness.
- [System traces](system-traces.md) — Android Perfetto and iOS simulator Time Profiler capture with local artifacts.
- [Android and iOS simulator runtime debugger](debugger.md) — process attachment, breakpoints, and bounded runtime inspection.

## Toolset profiles

To reduce upfront MCP tool-schema token usage, start the server with a comma-separated list of profiles via `--tools=<profiles>` (or `--tools <profiles>`) or the `MOBILE_DEBUG_MCP_TOOLS` environment variable (`--tools` takes precedence):

| Profile | Tools | Description |
| --- | ---: | --- |
| `all` (default) | 57 | Full toolset (backward-compatible default) |
| `core` | 37 | App lifecycle, observation, waits, assertions, targeting, input, readiness, diagnostics, and journeys |
| `debugger` | 11 | Android and iOS simulator runtime debugger tools |
| `traces` | 5 | Android Perfetto and iOS simulator system trace tools |
| `network` | 4 | Network activity and HTTP trace tools |

Combine profiles as needed (for example `--tools=core,network`). Calling a tool excluded by the active profile returns an MCP error (`isError: true`) with code `TOOL_DISABLED` naming the profile that enables it. Invalid profile names fail fast at startup.

## Interaction principles

Interactive flows follow a common sequence:

**RESOLVE → ACT → WAIT (if needed) → EXPECT**

- Resolution identifies the target before an action.
- Actions report execution; successful dispatch alone does not establish the intended outcome.
- `wait_for_*` tools resolve targets and synchronize with UI changes.
- `expect_*` tools verify the final outcome using explicit assertions.
- Observation tools provide evidence for targeting, assertions, and diagnosis; collecting evidence alone does not establish success.
- `get_system_status` identifies available toolchains and missing prerequisites before environment-sensitive operations. Explicit tool paths override automatic discovery when needed.

## Reading examples

Inputs are MCP tool arguments, not shell commands. Replace example device IDs,
app identifiers, and UI labels with values from your environment. Response
examples show relevant fields and may omit optional metadata, execution traces,
and [evidence correlation](correlated-evidence.md). Clients receive JSON in MCP
text content blocks, with additional image blocks for screenshot tools.

Parameter spelling varies by tool: for example, standalone UI waits use
`timeout_ms`, while journeys and readiness tools use `timeoutMs`. Follow the
individual tool's input contract rather than translating names between tools.
