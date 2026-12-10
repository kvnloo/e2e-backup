---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/web': patch
---

Add `screen.logs` and `screen.errors` on a window screen: the console entries and uncaught errors of that tab or window alone, with the same `snapshot()` and `watch()` as `app.logs` and `app.errors`. A closed screen keeps its entries. An engine names the screen of a `console` or `pageError` event with `screenId`, and the first screen with `firstScreen`. `@e2e-dev/web` names the tab of each message and error, its frames' and dedicated workers' included, and keeps naming it across a CDP reconnect.
