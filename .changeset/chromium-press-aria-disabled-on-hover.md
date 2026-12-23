---
'@e2e-dev/web': patch
---

Fix `click()` on Chromium for a button that sets `aria-disabled` as the pointer enters it. It failed with `it is disabled` and the click was lost. Now the click goes through, as in Playwright. A button that becomes natively `disabled` as the pointer enters is still refused.
