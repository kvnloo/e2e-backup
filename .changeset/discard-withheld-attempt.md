---
"@e2e-dev/core": patch
---

Add `video: 'retain-on-failure'` support for Chromium field masking. If Chromium withholds the video, a passing attempt still discards it without a cleanup error.
