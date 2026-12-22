---
'@e2e-dev/dom': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
---

Fix `getByRole()` naming an element whose `aria-labelledby` points to a `<fieldset>`, `<figure>`, or `<table>` from all of its content, field labels and values included. It now reads only the `<legend>`, `<figcaption>`, or `<caption>`, as Playwright does, so `<button aria-labelledby="edit address">` is `Edit Home address`.
