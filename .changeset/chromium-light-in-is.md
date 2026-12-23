---
'@e2e-dev/web': patch
---

Fix a `:light()` inside `:is()` or `:where()`, such as `footer :is(a, :light(button))`, also matching buttons inside an open shadow root on Chromium, so `first().click()` could click a widget's shadow button. It now keeps `:light()` to the light DOM, as Playwright does.
