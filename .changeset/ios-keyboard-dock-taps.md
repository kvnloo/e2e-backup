---
'@e2e-dev/mobile': patch
---

Fix `locator.tap()` and `screen.tapAt()` reporting success when a tap hits the iOS keyboard or its Globe and Dictate buttons. Covered taps now fail with `ACTION_FAILED` and suggest dismissing the keyboard or scrolling. Taps also fail if repeated captures stay incomplete and cannot rule out keyboard coverage.

On iOS, `screen.keyboard.dismiss()` now reports an error if the keyboard keeps moving or an incomplete screen capture leaves keyboard visibility unknown. If this happens after a gesture during cached replay, the agent gets a warning to check the screen before trying again.
