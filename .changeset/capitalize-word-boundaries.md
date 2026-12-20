---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Fix `toHaveText`, `toContainText`, and `textContent()` on an element styled `text-transform: capitalize` that also holds an open shadow root reading words in a different case than Chromium draws them. `<button lang="ja">日本語help</button>` now reads `日本語Help`.
