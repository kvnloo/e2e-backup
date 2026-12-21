---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `toHaveAccessibleName()` reading the text of a `status`, `alert`, or list item with no label as its name. An `<output>` that says `Changes saved.` now has the empty name Playwright reads, as `getByRole('status', { name: '' })` already found. The agent's observation still shows these by their text.
