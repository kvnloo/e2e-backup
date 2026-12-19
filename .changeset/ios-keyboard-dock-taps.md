---
'@e2e-dev/mobile': patch
---

Fix `locator.tap()` and `screen.tapAt()` reporting success when a tap hits the iOS keyboard or its Globe and Dictate buttons. Covered taps now fail with `ACTION_FAILED` and suggest dismissing the keyboard or scrolling.

On iOS, `screen.keyboard.dismiss()` now reports an error if the keyboard keeps moving or an incomplete screen capture leaves keyboard visibility unknown.
