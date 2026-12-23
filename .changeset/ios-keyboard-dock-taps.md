---
'@e2e-dev/mobile': patch
---

Fix `locator.tap()` and `screen.tapAt()` reporting success when a tap hits the iOS keyboard or its Globe and Dictate buttons. Locator actions, including focus taps during `fill()` and `clear()`, wait for the keyboard to uncover the target and fail with `ACTION_FAILED` if it stays covered. For coordinate taps and `locator.tap({ position })`, check the target again before retrying.

On iOS, `screen.keyboard.dismiss()` now reports an error if the keyboard keeps moving or an incomplete screen capture leaves keyboard visibility unknown. If this happens after a gesture during cached replay, the agent gets a warning to check the screen before trying again.
