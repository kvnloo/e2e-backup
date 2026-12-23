---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Fix `toHaveText`, `toContainText`, and `textContent()` on an element that contains an open shadow root adding a space around a hidden block. `$<div hidden="until-found">Coupon</div>120` and a `visibility: hidden` block now read `$120`, as `innerText` does.
