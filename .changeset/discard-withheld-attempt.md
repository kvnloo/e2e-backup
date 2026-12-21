---
"@e2e-dev/core": patch
---

Add `video: 'retain-on-failure'` support for Chromium field masking. A passing attempt ignores `POLICY_DENIED` when Chromium has already discarded the masked video. Capture timeouts and encoder failures still report cleanup errors.
