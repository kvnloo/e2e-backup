---
'@e2e-dev/desktop': patch
---

Typing, and a swipe of the whole window, on a window deeper than `desktop({ maxDepth })` reads now fail saying the read stopped at that limit and to raise it, instead of saying no field has keyboard focus or nothing scrolls.
