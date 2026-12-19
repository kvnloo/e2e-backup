---
'@e2e-dev/core': patch
---

Stop cached replay at a failed `dismiss_keyboard` so later taps can't run without the gesture they depended on. The tool also asks the agent to check whether the target is clear.
