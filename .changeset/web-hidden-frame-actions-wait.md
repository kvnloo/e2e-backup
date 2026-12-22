---
'@e2e-dev/web': patch
---

Fix `check()`, `uncheck()`, `click()`, and other pointer actions on a node inside a hidden `<iframe>` acting at once. They now wait until the frame is shown, so a frame that sets up its controls before it shows them ends in the state the test asked for.
