---
'@e2e-dev/web': patch
---

Fix locators, actions, and screenshots on Chromium failing with `EVALUATE_FAILED` or misbehaving when the page replaces, deletes, or extends JavaScript and DOM built-ins, as Prototype.js, MooTools, and top-level classes named `Map` or `Element` do.
