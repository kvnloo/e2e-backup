---
'e2e': patch
'@e2e-dev/core': patch
---

Add synchronous string factories to `agent.act` params and replay fresh inputs by field reference so matching text cannot redirect a click or change a selection.

```ts
await agent.act('Save a reminder named {name} that repeats Daily', {
  params: { name: () => crypto.randomUUID() },
});
```

Re-record older `unique()` steps before using `--strict-cache`. See [fresh inputs](https://e2e.com/docs/reference/agent#unique).
