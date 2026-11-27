# iOS UI-tree performance

This benchmark implements the simulator protocol in [Spec 037](../../specs/037-ios-ui-tree-latency/spec.md). It builds a UIKit fixture and drives the installed app through the built MCP server over stdio. The network fixture listens on loopback and releases each response only after an observation has confirmed the loading state.

## Run

Use Node 22 or later, Xcode with an iOS simulator SDK, fb-idb and a compatible idb companion. Boot a dedicated simulator and verify that idb can describe its UI and deliver taps. Set `MCP_IDB_PATH` if the installed client is outside the normal search locations. A measured run requires a clean checkout.

```sh
npm run build
export IOS_LATENCY_DEVICE_ID=your-isolated-simulator-udid
export IOS_LATENCY_REPORT_PREFIX=/tmp/ios-ui-tree
npx tsx test/device/automated/latency-ios/ui-tree-benchmark.ts --smoke
npx tsx test/device/automated/latency-ios/ui-tree-benchmark.ts
```

The runner installs and removes its own app. It refuses to proceed if that fixture is already installed. Set a distinct report prefix to keep smoke and measured output. Use `--network-only` to run the two network cases independently when the static journey is blocked. The report marks static coverage as unmeasured.

## Evidence

The [simulator smoke](smoke.md) passed both network delays and failed at the first static tap. The server resolved the target using iOS's `resource_id` field. On the same simulator, a direct `idb ui tap` confirmed that companion 1.1.8 expected SimulatorKit under Xcode's `Contents/Developer/Library/PrivateFrameworks`. Xcode 27.2 build 27B52 ships it under `Contents/SharedFrameworks`. Static measurement requires a compatible companion and Xcode combination. The smoke report records a development build and is excluded from performance estimates.
