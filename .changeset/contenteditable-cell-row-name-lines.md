---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Fix `getByRole()` on Chromium naming a row or other container around a contenteditable element differently from Playwright. `<tr><td>Owner</td><td contenteditable>Bob<br>Jones</td></tr>` is now named `Owner Bob Jones`, not `Owner BobJones`, and the `aria-label` or `title` of the contenteditable element is now used in the name.
