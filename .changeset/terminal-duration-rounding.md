---
'e2e': patch
---

Durations just under a second in the terminal output (test and step times, the summary's `Duration`, and the MCP server's test result) now read `1.00s` instead of `1000ms`. A duration of exactly one second reads `1.00s` too.
