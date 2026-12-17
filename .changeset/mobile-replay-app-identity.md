---
'@e2e-dev/mobile': patch
---

Fix cached `agent.act()` steps missing with `wrong-context` on every build whose bundle id differs from the recorded one. Set the target's `identity` (or `launch(engine, { identity })`) and a device location names the app under test by that identity instead of its bundle id, so one recording replays across build flavors such as `com.example.app.dev` and `com.example.app.pr123`.

Recordings of an app whose `identity` differs from its bundle id miss once and are recorded again. Apps without `identity` are unchanged.
