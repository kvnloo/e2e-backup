---
'@e2e-dev/desktop': patch
---

A locator on a window deeper than `desktop({ maxDepth })`, or holding more than the 8,000 elements a read takes, now fails at once with `ACTION_FAILED` naming the limit to raise. Before, it read again until its timeout and failed as "node became stale", which never named the limit. A window the app answered for only in part, or a locked screen, is still read again until the timeout.
