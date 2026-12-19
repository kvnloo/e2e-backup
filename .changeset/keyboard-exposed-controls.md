---
'@e2e-dev/core': patch
'@e2e-dev/decision': patch
---

Guide the built-in agent and Decision to tap the visible part of a control when the keyboard blocks a tap by id and dismissal or scrolling cannot uncover it. Decision locates points on the current screenshot while the keyboard is visible so a repeat tap cannot reuse an old position after the layout moves.
