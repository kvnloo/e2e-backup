---
'@e2e-dev/core': patch
'e2e': patch
---

Add `subscribe(listener, { signal })` to `app.logs`, `app.errors`, `screen.logs`, and `screen.errors`: it calls `listener` with each entry the stream holds, oldest first, then with each one that arrives, until the returned function runs, `signal` aborts, or the attempt ends. Each entry is redacted with what the attempt knows when it is delivered, and a listener that throws or rejects is ignored. In `e2e mcp`, `run_code` on a held test reads the test's `app.logs` and `app.errors`, and a `snapshot()` of them is a read that `test_lines` leaves out.
