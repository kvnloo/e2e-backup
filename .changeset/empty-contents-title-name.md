---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Fix `getByRole()` and `toHaveAccessibleName()` adding the `title` of an empty `display: contents` element to the name of the control around it, such as an empty badge wrapper slotted into a button ("Book Discount"). The element now adds nothing, as in Playwright and Chrome's accessibility tree.
