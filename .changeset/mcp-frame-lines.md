---
'e2e': patch
'@e2e-dev/web': patch
---

Fix `e2e mcp` recording no test line for actions on observed controls inside iframes. The recorded line uses `screen.frameLocator()` for each verified frame. Inside frames, `type_secret` still records only a comment because the destination can change on replay.
