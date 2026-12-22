---
"@e2e-dev/web": patch
---

Fix Chromium evaluating `:nth-match()` and layout pseudo-classes such as `:below()` once per scope element in a `:scope` selector after `>>`. As in Playwright, they now count from the parent of the scope, so `tr >> :scope > :nth-match(td, 2)` matches only the second `td` of a table body, not the second cell of every row.
