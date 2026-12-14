---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/electron': patch
---

Scrub URL credentials, query strings, and fragments from navigation and MCP `open_session` failure messages even when the input path was relative or a redirect introduced them; omit `target` from the agent `type` and `press` tool schemas when the engine supports only focused keyboard input so MCP JSON Schema generation succeeds; use the `navigation` timeout budget for Electron `screen.reload()`.
