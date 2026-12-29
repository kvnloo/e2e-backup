---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
---

Fix secret fills typing into a plain text field when the app replaces a password field with it as the field takes focus. A `fill()` with a secret, or an agent's secret fill, now fails instead.
