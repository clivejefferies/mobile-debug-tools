# iOS UI-tree smoke

Status: fail. Unrun attempts: 0. Physical iOS unmeasured.

| Case | Successful/measured | MCP p50 ms | MCP p95 ms | Failures | Warm-up failures |
| --- | ---: | ---: | ---: | ---: | ---: |
| static | 0/1 | — | — | 1 | 0 |
| network_100ms | 1/1 | 3651.3 | 3651.3 | 0 | 0 |
| network_1500ms | 1/1 | 3701.7 | 3701.7 | 0 | 0 |

Round-trip time sums MCP requests. Flow time includes the intentional network delay and inter-request work. Setup and cleanup are outside these intervals. Nested stage timings can overlap.

See the companion JSON for provenance and individual acquisition, consumer and attempt records.
