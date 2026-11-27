# Measure iOS UI-tree latency

- Source: [GitHub issue #89](https://github.com/clivejefferies/mobile-debug-tools/issues/89), opened by Clive Jefferies on 2026-10-30.
- Captured: 2026-11-18. Status: approved on 2026-11-18. The requester replied “ok” to the simulator-first scope in the ticket #89 Codex chat.

[Specification 019](../019-ui-tree-observation-performance/spec.md) reports paired Android measurements. iOS remains unmeasured. The [iOS Settings smoke run](../../benchmarks/end-to-end-latency/ios-smoke.md) stopped during readiness, before collecting samples.

Build a reproducible iOS simulator fixture with a static interaction journey and a deterministic, locally served in-place UI update. Apply Spec 019's sampling and freshness protocol. Report physical tree reads, acquisition and parsing time, consumer timings by step and purpose, end-to-end p50/p95, and failures. Save reproducible benchmark artifacts, identify the exact server build, simulator runtime, Xcode and idb versions, and update the project's coverage record. Report physical-device coverage separately.

The baseline should identify which phase dominates elapsed time and whether an optimization is warranted. Any candidate requires paired evidence against the existing performance gates and must preserve post-dispatch freshness, independent stabilization samples, device isolation, and cancellation through child-process exit. The baseline work preserves MCP tool contracts for existing clients.

Confirm a working isolated simulator and idb before collecting samples. Simulator measurements are the proposed initial scope. The baseline will inform whether to propose any runtime change.
