---
'@e2e-dev/web': patch
---

On Chromium, `setInputFiles()` with a file from memory, and `setInputFiles([])`, no longer fail or upload wrong bytes when a page script replaces the global `File`, `DataTransfer`, or `atob`. The engine now builds the files where page scripts cannot reach them, as Playwright does.
