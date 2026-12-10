---
'@e2e-dev/mobile': patch
'@e2e-dev/e2b': patch
'@e2e-dev/limrun': patch
'@e2e-dev/revyl': patch
'@e2e-dev/testmu': patch
'@e2e-dev/browserstack': patch
---

Bump agent-device, `@agent-device/revyl`, and `@agent-device/testmu` to 0.22.0. `@e2e-dev/e2b`, `@e2e-dev/limrun`, `@e2e-dev/revyl`, and `@e2e-dev/testmu` match their agent-device to the engine's, so they now need `@e2e-dev/mobile` 0.14.0 or newer, the first release that runs 0.22.0.

agent-device 0.22 no longer bundles the BrowserStack and Limrun providers. `@e2e-dev/browserstack` now depends on `@agent-device/browserstack` and `@e2e-dev/limrun` on `@agent-device/limrun`, at the engine's version, and each lease's daemon loads the plugin from a home of its own. `@e2e-dev/browserstack` now needs `@e2e-dev/mobile` 0.14.0 or newer.

An agent-device 0.22 client no longer starts a daemon. The mobile engine starts the local daemon for `AGENT_DEVICE_STATE_DIR` (or agent-device's default) before it drives a local device, and each provider lease starts its own daemon, so a run needs no setup step.

agent-device 0.22 sends a first-party credential only over https or loopback http. A remote daemon a lease names over plain http on another host is refused; `AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT=1` overrides.

On an iOS simulator, agent-device now sends taps and field clears as touchscreen and keyboard events inside the simulator, with no XCTest fallback. A simulator that has lost those input services fails the step with `UNSUPPORTED_CAPABILITY` and a hint to restart the simulator.
