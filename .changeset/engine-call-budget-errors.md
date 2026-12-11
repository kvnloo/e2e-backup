---
'e2e': patch
'@e2e-dev/core': patch
---

Fail the next step with an engine's `error` event (a failing route or dialog handler, an unhandled native dialog), for every engine, instead of only when the attempt settles. Steps an engine builds with `step` count too.

For engine authors, `raceAbort` in `e2e/engine` now throws `OPERATION_TIMEOUT` when the call's budget ran out instead of `CANCELLED`, and `CallBudget` keeps one call's deadline and reports a failure after input went out as `ACTION_MAY_HAVE_COMMITTED`:

```ts
const budget = new CallBudget(call, 'kiosk tap');
await budget.run(() => budget.send(() => session.tap(ref.id)));
```

See [CallBudget](https://e2e.com/docs/reference/engine#callbudget).
