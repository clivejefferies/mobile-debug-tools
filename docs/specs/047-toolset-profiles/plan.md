# Plan: Toolset Profiles, Description Tightening & Schema Size Budget

- **Intent:** [intent.md](intent.md)
- **Spec:** [spec.md](spec.md)
- **Approval:** User delegated decisions on 2026-12-21

## Implementation Checklist

- [x] Add `src/server/toolsets.ts` with profile definitions (`all`, `core`, `debugger`, `traces`, `network`), CLI/env parser (`parseToolsetProfiles` / `resolveToolsetConfig`), tool filter (`filterToolDefinitions`), and lookup helper (`findProfilesForTool`).
- [x] Update `src/server-core.ts` so `createServer(options)` accepts an optional toolset selection, filters `ListTools`, and rejects excluded known tools in `CallTool` with `isError: true` and `code: 'TOOL_DISABLED'`.
- [x] Update `src/server.ts` to parse `--tools` / `MOBILE_DEBUG_MCP_TOOLS` and pass it to `createServer`, exiting non-zero on invalid configuration.
- [x] Tighten repeated boilerplate paragraphs in `src/server/tool-definitions.ts`.
- [x] Regenerate `test/fixtures/contracts/tool-definitions.json` and verify only `description` fields changed (identical names, order, `inputSchema`, and defaults).
- [x] Add `test/unit/server/toolsets.test.ts` covering profile completeness (union = 57, disjoint non-`all` profiles), CLI/env parsing & precedence, invalid profile errors, `ListTools` filtering, and `TOOL_DISABLED` responses.
- [x] Add `test/unit/server/tool_schema_budget.test.ts` reporting per-profile compact bytes/tokens and enforcing the ceiling for `all` and `core < all`.
- [x] Update `docs/tools/TOOLS.md` and `docs/CHANGELOG.md` with `--tools` / `MOBILE_DEBUG_MCP_TOOLS` usage and schema footprint reduction.
- [x] Run `npm run verify` and record actual results below.

## Verification Mapping

| Acceptance Criterion | Check |
| --- | --- |
| Profile filtering & composition | `test/unit/server/toolsets.test.ts` |
| CLI precedence & invalid profile error | `test/unit/server/toolsets.test.ts` |
| `TOOL_DISABLED` on excluded tool call | `test/unit/server/toolsets.test.ts` |
| Tightened descriptions, unchanged schemas | `test/unit/server/tool_definitions_parity.test.ts`, `contract.test.ts`, `conditional_schema.test.ts` |
| Measurable footprint reduction & budget | `test/unit/server/tool_schema_budget.test.ts` |
| Full repo checks | `npm run verify` |

## Device Check Note

Server-level schema registration/filtering change; no native device interaction modified. Automated device tests are not required.

## Results

- **Schema footprint** (`tool_schema_budget.test.ts`):
  - `all`: 85,639 B (~21,410 tokens, 57 tools) — down **5,254 B (-5.8%)** from 90,893 B baseline (budget ceiling: `86,500 B`). Only 22 descriptions changed; zero `inputSchema`, default, or ordering changes.
  - `core`: 67,668 B (~16,917 tokens, 37 tools) — **23,225 B (-25.6%)** below original baseline.
  - `debugger`: 7,930 B (~1,983 tokens, 11 tools).
  - `traces`: 3,389 B (~848 tokens, 5 tools).
  - `network`: 6,655 B (~1,664 tokens, 4 tools).
- **`npm run verify`**:
  - `npm run lint` (`eslint`, `check:quality`, `check:architecture`): **PASS** (4 rules, 874 edges).
  - `npm run build` (`tsc`): **PASS**.
  - `npm run test:unit`: failed once on unrelated timing-sensitive `server/readiness-retained-deadline.test.ts` (under full-suite load); passed immediately when re-run standalone.
  - New/modified server tests (`tool_definitions_parity.test.ts`, `toolsets.test.ts`, `tool_schema_budget.test.ts`, `readiness-retained-deadline.test.ts`): **PASS**.
  - `npm run check:agent-plugin`: **PASS**.
- **CLI smoke test:** `node dist/server.js --tools=bogus` exits code `1` with invalid profile error.

