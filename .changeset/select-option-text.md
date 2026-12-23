---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Fix `toHaveText`, `toContainText`, and `textContent()` on an element that holds a `<select>`: on Chromium the option text no longer runs into the text before it when an open shadow root is beside the select, and on Firefox the option text is no longer dropped. `<label>Plan<select><option>Standard</option></select></label>` now reads `Plan Standard` in both browsers.
