---
'@e2e-dev/core': minor
---

**Breaking:** `launch()` returns the first context, typed `CoreContext`, instead of a host. It holds `screen`, `app`, `agent`, `storage`, the engine's members, `create()`, and `close()`. Closing it closes every context `create()` made, then the engine.

```diff
- import { launch } from '@e2e-dev/core';
- await using host = await launch(web(), { app: { url }, secrets: { PASSWORD } });
- await using session = await host.newSession();
- await session.app.open('/login');
- await session.screen.getByLabel('Password').fill(host.secret('PASSWORD'));
+ import { launch, secrets } from '@e2e-dev/core';
+ await using context = await launch(web(), { app: { url }, secrets: { PASSWORD } });
+ await context.app.open('/login');
+ await context.screen.getByLabel('Password').fill(secrets.get('PASSWORD'));
```

- **More contexts**: `context.create({ name, storage, signal })` opens another context on the same worker. Any number may be open at once.
- **Storage**: `context.storage.get()` reads cookies and local storage as one plaintext `Blob`; `storage.set(blob)`, `create({ storage })`, and `launch({ storage })` restore it, and `storage.clear()` clears it. The same `Blob` object carries, in-process, the secrets to redact, the engine version and app that read it (`SESSION_MISMATCH`), and its expiry (`SESSION_EXPIRED`).
- **Agent**: `launch({ agents, cache })` takes what `e2e.config.ts` takes, and `context.agent` runs it. `act(instruction, { cacheKey })` keeps one call's recording apart from another of the same instruction.

| Removed | Use |
| --- | --- |
| `Host`, `Session`, `SessionContext`, `SessionControls`, `SessionMembers`, `CoreFixtures` | `CoreContext` |
| `NewSessionOptions`, `host.newSession()` | `CreateContextOptions`, `context.create()` |
| `session.saveState()`, `SessionState`, `SessionStateKeyOptions` | `context.storage.get()`, then `launch({ storage })` or `create({ storage })` |
| `host.secret()` | `secrets.get(name)` |
| `CoreAgent`, `UncheckedAgent`, `CachingAgent`, `CachingActOptions` | `Agent`, `ActOptions` |
| `session.setDefaultTimeout()` | `launch({ timeout })` |
| `launch({ env })`, `launch({ handleSignals })` | `process.env`, and your own signal handling |
| deprecated aliases on a session, such as `session.browser` | the engine's members on `context` |

`createAgent(context, options)` takes a context. With `cache`, `act` no longer needs `cacheKey`, and `act(instruction, { cache: false })` fails with `INVALID_ARGUMENT`: make the agent without `cache` to run live.
