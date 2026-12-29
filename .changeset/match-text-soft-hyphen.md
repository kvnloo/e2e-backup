---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `toHaveText` and `toContainText` failing on text with a soft hyphen or zero-width space that `getByText` matches. Text assertions now ignore U+00AD and U+200B, as web locators do.
