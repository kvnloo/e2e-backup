---
'@e2e-dev/web': patch
---

Fix `locator.fill()` on Chromium failing with `ACTION_FAILED` ("did not keep keyboard focus") on a `contenteditable` editor whose focus handler moves focus to an editable block inside it, as block editors do. The text now replaces the editor's contents, as in Playwright.
