---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Fix `toHaveText`, `toContainText`, and `textContent()` dropping a space or line break that an open shadow root draws between two runs of text, so `<p>Shared by<note-separator></note-separator><span>Mina</span></p>` with a root holding `' '` now reads `Shared by Mina`.
