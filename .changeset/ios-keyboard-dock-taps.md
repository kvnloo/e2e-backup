---
'@e2e-dev/mobile': patch
---

On iOS, partly exposed controls now count as visible for `toBeVisible()`, `toBeHidden()`, and `getByRole()`. Locator actions wait for the keyboard to uncover the tap point, including when focusing a field, and coordinate taps fail with `ACTION_FAILED` if they would hit the keyboard or its dock.
