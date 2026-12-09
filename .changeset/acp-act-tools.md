---
"@e2e-dev/acp": patch
---

`agent.act(..., { tools })` works with `claudeCode()`, `codex()`, `devin()`, `antigravity()`, and `acp()`. A step that passes a tool the agent's session does not list starts a fresh session.

The tools an ACP agent lists mask registered secrets in the `description`, `title` and `$comment` texts of their input schemas and in their validation errors, as the built-in agent does. A tool with its own `toModelOutput` sends what that returns, as the built-in agent's model reads it. A tool whose input schema is not an object, or whose name an MCP server cannot list (such as `toString`), fails before its session starts.

`@e2e-dev/acp` needs `e2e` 0.26.0 or later, the first release with the project tools it lists. Passing tools to one `agent.act` call needs `e2e` 0.27.0.
