---
'@e2e-dev/web': patch
---

On Chromium, `click()` on a fully visible element under a perspective 3D transform inside an iframe pressed the centre of its bounding box and hit a different child than Playwright. It now presses the middle of the drawn shape, as in the top-level page.
