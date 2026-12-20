---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/desktop': patch
'@e2e-dev/electron': patch
'@e2e-dev/web': patch
'@e2e-dev/mobile': patch
---

Add `EngineScreens.screenKind` (`'tab' | 'window'`, default `'tab'`) so engines declare how screens are named in agent prompts, screen headers, and session errors, and declare `screenKind: 'window'` in `@e2e-dev/desktop` and `@e2e-dev/electron`.
