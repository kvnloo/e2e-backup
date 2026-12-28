---
'@e2e-dev/core': patch
---

Skip saving a step when a failed iOS keyboard dismissal may have moved the screen. If the device refused the gesture before sending input, verified recovery actions remain replayable. Editing the dismissal summary in a recording no longer bypasses the retry safeguard.
