---
'@e2e-dev/dom': patch
---

Add `isolatedReaderScripts(channel, queryChannel)` for browser engines that read the page from an isolated world. Install its `receiver` in that world and its `hook` in the page before any page script runs, and evaluate `replay` in the isolated world once a paused page resumes.
