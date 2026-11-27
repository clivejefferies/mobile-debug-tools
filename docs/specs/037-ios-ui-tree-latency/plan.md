# Implementation and verification

Scope approved on 2026-11-18 in the ticket #89 Codex chat. See [intent](intent.md) and [specification](spec.md).

- Build a UIKit simulator fixture with stable identifiers for the six transitions and a resettable loopback HTTP case.
- Reuse the owned stdio session and reporting helpers. Run the static journey and both network cases with explicit simulator selection, per-attempt reset, bounded waits, and sanitized JSON and Markdown evidence.
- Audit iOS acquisition metrics and keep any corrections behind the existing opt-in measurement interface.
- Run correctness tests and an isolated smoke run. Take a clean, built baseline before considering an optimization.

| Spec criterion | Verification |
| --- | --- |
| 1 | Run the iOS fixture smoke, then three warm-ups and ten measured attempts per case on the same isolated simulator. Confirm both artifact formats and examine phase durations. |
| 2 | Run focused unit tests for acquisition accounting, observation freshness and cancellation, and network assertion ordering. |
| 3 | Run `npm run verify` and `npm run test:device`, then record simulator smoke and teardown separately. |
| 4 | Review server and fixture hashes and checkout status. Candidate comparisons require separate scope approval. |

Use the checkout's Node tooling, Xcode 27.2, a booted simulator runtime, and the configured fb-idb client and companion. A read-only host probe found two already booted iPhone 17 Pro simulators on iOS 26.4. Use a dedicated simulator for the benchmark. Record actual versions and device model in the report.
