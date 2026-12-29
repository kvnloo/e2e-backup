---
'e2e': patch
---

Fix secret redaction missing a value with a trailing newline, such as one read from a file, once a single-line field or the app shows it without the newline. Model prompts, terminal output, reports, and traces now show `<secret:name>` for it when at least 6 characters remain without the newline.
