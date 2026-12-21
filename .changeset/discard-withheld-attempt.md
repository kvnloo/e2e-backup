---
"@e2e-dev/core": patch
---

Add support for `video: 'retain-on-failure'` in Chromium field masking. A passing attempt ignores `POLICY_DENIED` if Chromium already discarded the masked video. Capture timeouts and encoder failures still report cleanup errors.
