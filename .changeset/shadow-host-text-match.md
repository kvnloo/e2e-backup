---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `getByText()` matching a shadow host whose shadow root holds the text split across its children or as bare text. `getByText('USD 42.00')` no longer matches `<x-price>` whose shadow root is `<span>USD </span><b>42.00</b>`, as in Playwright.
