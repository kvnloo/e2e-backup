---
'@e2e-dev/desktop': patch
---

Typing, a swipe of the whole window, and a hover or double-click on a node with no ref, on a window deeper than `desktop({ maxDepth })` reads or past the 8,000 elements a read takes, now fail at once saying the read stopped at that limit and to raise it. Before, typing said no field has keyboard focus, a swipe said nothing scrolls, and a hover or double-click read again until its timeout.
