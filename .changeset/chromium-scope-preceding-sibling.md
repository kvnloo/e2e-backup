---
'@e2e-dev/web': patch
---

Fix a selector after `>>` whose `:scope` follows a sibling combinator, such as `article >> h2 + :scope > button`, matching nothing on Chromium. It now matches the buttons of the articles after the heading, as Playwright does.
