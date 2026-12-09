---
"e2e": patch
"@e2e-dev/html-reporter": patch
---

The runner samples CPU, memory, event loop delay, and container CPU throttling while tests run, and warns when the machine is too loaded for its workers, a common cause of timeouts and flaky tests. The warning shows in the terminal summary, the markdown report, and the HTML report. `report.json` records the samples as `run.systemLoad`, and a merged report keeps each shard's on `run.merge.shards`.
