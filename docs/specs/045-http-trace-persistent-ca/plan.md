# Plan 045: Reusable Local Dev CA for Android HTTP Proxy Tracing

- **Intent:** [intent.md](./intent.md) (Approved 2026-12-19)
- **Spec:** [spec.md](./spec.md) (Approved 2026-12-19)

## Affected Files

1. `src/contracts/http-trace.ts` — `HttpTraceCaMode`, `HTTP_TRACE_DEFAULTS.persistentCaValidityDays`, `caMode` / `rotateCa` validation.
2. `src/observe/network/http-trace/ca.ts` — `ProxyCa` interface (`mode`, `reused`, `isSessionCleanedUp()`), `createOrLoadPersistentCa()`, isolated per-session leaf working directory, auto-regeneration on missing/corrupt/mismatched/near-expiry CA, rotation with key shredding.
3. `src/observe/network/http-trace/proxy.ts` — `caMode`, `rotateCa`, `caDir` options wired to `createEphemeralCa` / `createOrLoadPersistentCa`.
4. `src/observe/network/http-trace/lifecycle.ts` & `src/observe/network/http-trace/manager.ts` — pass `caMode`/`rotateCa` into `startProxy`, expose `ca.mode`, `ca.reused`, `ca.key_destroyed_on_stop`, handle persistent CA cleanup with zero warnings.
5. `src/observe/network/http-trace/setup.ts` — persistent vs ephemeral Android guidance + restart-app step.
6. `src/server/definitions/observe.ts` & `test/fixtures/contracts/tool-definitions.json` — add `caMode` and `rotateCa` to `start_http_trace` inputSchema.
7. `docs/tools/observe.md`, `docs/tools/TOOLS.md`, `agent-plugin/skills/mobile-debug-mcp/SKILL.md` (+ synced plugin copies via `npm run sync:agent-plugin`), `docs/CHANGELOG.md`.
8. `test/unit/observe/http-trace-persistent-ca.test.ts` — unit tests covering AC1–AC5.

## Implementation Checklist

- [x] Update `src/contracts/http-trace.ts` with `HttpTraceCaMode`, `caMode`, `rotateCa` validation.
- [x] Implement `createOrLoadPersistentCa` and isolated leaf working dir in `src/observe/network/http-trace/ca.ts` (respecting quality limits: <=500 lines/file, <=80 lines/fn).
- [x] Wire `caMode`, `rotateCa`, `caDir` through `proxy.ts`, `lifecycle.ts`, `manager.ts`.
- [x] Update `setup.ts` guidance for persistent Android CA and restarting already-running apps.
- [x] Update `src/server/definitions/observe.ts` and `test/fixtures/contracts/tool-definitions.json`.
- [x] Update `docs/tools/observe.md`, `docs/tools/TOOLS.md`, `agent-plugin/skills/mobile-debug-mcp/SKILL.md`, `docs/CHANGELOG.md`, and run `npm run sync:agent-plugin`.
- [x] Add unit tests in `test/unit/observe/http-trace-persistent-ca.test.ts`.
- [x] Run `npm run verify` and live Android emulator verification.

## Verification Mapping

| AC | Check | Command |
| --- | --- | --- |
| AC1 | Unit tests: two consecutive Android traces reuse CA, `reused: false -> true`, `ca_destroyed: false`, zero warnings, leaf dir removed | `npx tsx test/unit/observe/http-trace-persistent-ca.test.ts` |
| AC2 | Unit tests: iOS default ephemeral + Android explicit ephemeral shred CA (`ca_destroyed: true`) | `npx tsx test/unit/observe/http-trace-persistent-ca.test.ts` |
| AC3 | Unit tests: `rotateCa: true`, corrupted/expired auto-recovery, invalid `rotateCa` combos rejected | `npx tsx test/unit/observe/http-trace-persistent-ca.test.ts` |
| AC4 | Unit tests: in-memory HTTPS MITM through persistent CA validates against `ca.cert.pem` and leaf validity <= 15m | `npx tsx test/unit/observe/http-trace-persistent-ca.test.ts` |
| AC5 | Unit tests + `tool_definitions_parity.test.ts` + `agent-plugin-export.test.ts` | `npm run verify` |
| AC6 | Maintainer verify + live Android emulator check (`emulator-5554`: two consecutive proxy traces reuse CA + clean teardown) | `npm run verify` + live `tsx` check |

## Results

- **`npm run verify`**: **PASS** (`eslint`, `check:quality`, `check:architecture` across 867 edges, `tsc`, all `test/unit/**/*.test.ts` including `http-trace-persistent-ca.test.ts` and `tool_definitions_parity.test.ts`, and `check:agent-plugin`).
- **Live Android emulator (`emulator-5554`, built server handlers, isolated `MOBILE_DEBUG_MCP_CA_DIR`)**: **PASS**
  - Session 1 (`start_http_trace` default Android proxy): `ca.mode: "persistent"`, `reused: false`, `key_destroyed_on_stop: false`, SPKI `TFIdrbfPb4QnoJw9YqdesSuHSoTZU0Fnj6EQamzVZRU=`; `stop_http_trace` -> `proxy_restored: true`, `reverse_removed: true`, `ca_destroyed: false`, `warnings: []`.
  - Session 2 (`start_http_trace` default Android proxy): `reused: true`, identical `cert_path` and SPKI `TFIdrbfPb4QnoJw9YqdesSuHSoTZU0Fnj6EQamzVZRU=`; clean teardown.
  - Session 3 (`start_http_trace` with `rotateCa: true`): `reused: false`, rotated SPKI `a18kdWsQZprFT7UPABPV0onayq5z5bzMDIQqcyFApXc=`; clean teardown.
