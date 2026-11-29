---
'@e2e-dev/electron': patch
---

Locator text reads as the page renders it: a word the layout wraps with no space is one word, a shown `<br>` or a block boundary is a space, and text behind a modal dialog is found by `getByText`, as text behind inert content already was. A scoped query reaches the controls inside a `display: contents` wrapper. Node boxes sit where the page draws them under a page zoom, and a relative link reads against the page's `<base href>`.
