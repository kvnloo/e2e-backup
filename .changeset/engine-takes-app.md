---
'e2e': minor
'@e2e-dev/core': minor
'@e2e-dev/web': minor
'@e2e-dev/mobile': minor
'@e2e-dev/desktop': minor
'@e2e-dev/electron': minor
---

**Breaking:** Move the app under test from the target's `app` into the engine factory, and start the app as a `server()` service instead of a target `command`.

#### Migration

```diff
- import type { E2EConfig } from 'e2e';
+ import { defineConfig, server } from 'e2e';

- export default {
+ export default defineConfig({
+   services: {
+     app: server({ executable: 'pnpm', args: ({ port }) => ['dev', '--port', String(port)] }),
+   },
    targets: [{
-     engine: web({ viewport }),
-     app: {
-       url: 'http://127.0.0.1:0',
-       command: { executable: 'pnpm', args: ['dev', '--port', '{port}'] },
-       identity: 'shop',
-     },
+     engine: web({ viewport, app: { service: 'app' } }),
+     identity: 'shop',
    }],
- } satisfies E2EConfig;
+ });
```

- **Engine factories**: `web({ app: { url | service, basicAuth, permissions } })`, `mobile({ platform, app: { bundleId, appPath, launchArguments, permissions, linkBase } })`, `desktop({ app: { bundleId, appPath, launchArguments } })`, and `electron({ app: { appPath, launchArguments } })`. `mobile()` and `desktop()` need `bundleId` or `appPath`, and `electron()` needs `app.appPath` or `executablePath`; their types say so too. A target with an `app` key fails with `INVALID_CONFIG` and names the factory to move it to.
- **`identity`**: `app.identity` moves onto the target as `identity` (or `launch(engine, { identity })`) for every engine. On a device target it also names the app in a step's replay location.
- Electron checks `launchArguments` for NUL characters and reserved switches in both the factory and `app.open()`.
- **`server()`**: a service that spawns a process, polls `readyPath` on its URL until it answers 200-499, and yields `{ url, port }`. Without `port`, each run picks a free one, so two runs of one config never collide, while the targets of one run share one process. Without a fixed `port`, pass the chosen port to the process through an `args` or `env` function, or the config fails to load with `INVALID_CONFIG`. Both functions get `{ port, services }`, with typed values of the services in `needs`. `reuseExisting` needs a fixed `port`. The process group stops after the engines, and a forced Ctrl-C kills it at once. In `e2e mcp`, a session opened after a server's spawn options changed starts a fresh one.
- **Target `command` and `readyUrl`**: removed. Both fail with `INVALID_CONFIG` that points at `server()`.
- **`app: { service }`**: starts the named service (even with `autoStart: false`) and its transitive `needs` for any selected target whose engine opens it, and exposes it on `services`. `defineConfig` checks the service name and that it yields `{ url: string }`.
- **`environment`**: defaults to `test` and is no longer inferred from the app's host. Set `environment: 'staging'` or `'production'` on a target that runs against a deployed app.
- **`app.basicAuth.password`**: takes a plain string of at least 6 characters, not `secrets.get()`. `web()` redacts it, and the base64 `Authorization` token, without a `secrets` entry. Engines can declare their own `redactions`.
- **Replay cache and sessions**: entries key on the target's `identity`, else the engine's app identity (`service:<name>` for a served app, the bundle ID or normalized build path for native apps), else the origin and base path of the engine's URL. A served app keeps its entries when its port changes. Coming from 0.26, every recording misses once, since the cache key no longer holds the engine contract version, so `--strict-cache` fails: run once without `--strict-cache` to record them again, commit the cache, then turn `--strict-cache` back on. Set a stable target `identity` to keep future recordings across port and preview URL changes.
- **Reports**: target records carry `appIdentity` and the engine's `appFingerprint` in place of `baseOrigin`, and `e2e merge-reports` refuses shards that ran one target against different apps. A served web app on a loopback host compares without its port, so shards on different free ports merge, while different preview deployments do not. A packaged Electron app compares its `executablePath`, and a `file:` app inside the project its path from the project root.
- **`agent.assert` evidence**: a screenshot is kept only when the executor observed the screen before its verdict.
- **`@e2e-dev/core`**: `launch()` and `prepare()` take `identity` and `environment` in place of `app`: `launch(web({ app: { url } }))`. For an engine whose app is a service, pass its value in `services`, like `launch(web({ app: { service: 'frontend' } }), { services: { frontend: { url } } })`. TypeScript requires it, and `launch()` fails before it starts anything without it.
- **`e2e mcp`**: `open_session` has no `app` argument. Pass the app in the engine's options: `{engine: {package: "@e2e-dev/web", options: {app: {url}}}}`. Sessions on one config file share each service they need, and the summary lists them.
- In a session, a cross-target `launch()` gives the destination engine only the started services visible to that target.

See [`server()`](https://e2e.com/docs/reference/config#server) and [The app under test](https://e2e.com/docs/reference/config#the-app-under-test).
