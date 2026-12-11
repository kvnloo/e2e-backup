---
'@e2e-dev/mobile': minor
---

**Breaking:** the mobile engine runs agent-device 0.22.0, whose client only attaches to a daemon and never starts one. `DeviceClientConfig.daemonLifecycle` no longer takes `'managed'`, only `'attach'`. A custom `DeviceProvider` whose lease points `client.stateDir` at a daemon it starts must call agent-device's `ensureDaemon({ stateDir })` before `acquire` returns; `agentDeviceLeases()` from `@e2e-dev/mobile/lease` already does. The engine starts the local daemon for `AGENT_DEVICE_STATE_DIR` (or agent-device's default) itself, so a run on local devices needs no setup step.

A lease's `daemon.baseUrl` must be https or loopback http: plain http to another host is refused unless `AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT=1` is set. Use https, an SSH tunnel, or Tailscale Serve instead.

On an iOS simulator, agent-device now sends taps and field clears as touchscreen and keyboard events inside the simulator, with no XCTest fallback. A simulator that has lost those input services fails the step with `UNSUPPORTED_CAPABILITY` and a hint to restart the simulator.
