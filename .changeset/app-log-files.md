---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/html-reporter': patch
---

Keep what `app.logs` and `app.errors` captured as a file per context, `logs/default.jsonl` and `logs/<name>.jsonl` under each attempt's results directory: one JSON object per line, redacted with the secrets the attempt knows when it ends. The report lists each file as a `log` artifact, the trace page links it, and the HTML reporter embeds it as `application/x-ndjson`.

A session a test opens on a `launch()` host from a hook now keeps what it learned redacted until the test ends, as one on a host the test launched does. A serial group member's cleanup failure now fails the group attempt's cleanup, and the run, as an ordinary test's does.
