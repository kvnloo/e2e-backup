---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `getByRole('group', name)` not finding a native `<optgroup>` by its `label` attribute. `getByRole('group', 'Friday').getByRole('option', 'Intro')` now finds the option in `<optgroup label="Friday">`, as Playwright does.
