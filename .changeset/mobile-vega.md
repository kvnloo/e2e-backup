---
'@e2e-dev/mobile': patch
'e2e': patch
---

Add Amazon Vega OS TVs to the mobile engine: `mobile({ platform: 'vega' })` drives an app on the Vega Virtual Device or a connected TV, through the separately installed `@agent-device/vega` plugin. Screenshots, video, scrolling, deep links, and app data resets are not available there. See [Vega OS](https://e2e.com/docs/mobile#vega-os).

`context.pressRemote()` and the `tv_remote` tool now take `channel-up` and `channel-down`, on Android TV and Vega OS.

`e2e init` no longer puts a Vega OS target in the web CI job.
