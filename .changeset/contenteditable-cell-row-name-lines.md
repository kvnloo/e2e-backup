---
"@e2e-dev/dom": patch
"@e2e-dev/web": patch
---

Fix `getByRole()` on Chromium joining the lines of a contenteditable element with no space when it names a row or other container around it. `<tr><td>Owner</td><td contenteditable>Bob<br>Jones</td></tr>` is now named `Owner Bob Jones`, as Playwright names it.
