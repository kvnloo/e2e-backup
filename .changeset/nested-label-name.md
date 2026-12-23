---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Fix `toHaveAccessibleName()` and `getByRole()` repeating the text of a `<label>` nested inside another label of the same control, such as a toggle component inside a settings row label ("Notifications On On"). The control is now named "Notifications On", as in Playwright and Chrome's accessibility tree.
