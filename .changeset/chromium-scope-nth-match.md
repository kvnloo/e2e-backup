---
"@e2e-dev/web": patch
---

Fix Chromium evaluating `:nth-match()` and layout pseudo-classes such as `:below()` once per scope element in a `:scope` selector after `>>`. `tr >> :scope > :nth-match(td, 2)` now matches only the second `td` on the page, as in Playwright, not the second cell of every row.
