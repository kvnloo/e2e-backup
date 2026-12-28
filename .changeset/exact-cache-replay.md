---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Replay `agent.act()` recordings only when the URL path and every target match exactly. A changed path, query, fragment, test ID, or label now hands the step to the agent, or fails with `REPLAY_STALE` under `--strict-cache`. Before, replay could treat `/orders/123` and `/orders/999`, or test IDs `item-abcdefgh12` and `item-abcdefgh99`, as the same.

A step that goes over a recording limit is no longer saved. A `unique()` value is replaced only where it appears whole, so `unique('20')` leaves `Total $200.00` alone. In a URL it is also recognized percent-encoded or with `+` for spaces, but no longer as a slug.

#### Migration

Run once with a model and commit the updated recordings. If the app generates a new id in the URL or a test ID on every run, start the step from a seeded record:

```diff
- await screen.getByRole('button', 'New order').tap();
+ await screen.navigate('/orders/seeded-order');
  await agent.act('Pay for the order');
```

See [how a replay works](https://e2e.com/docs/cache#how-a-replay-works).
