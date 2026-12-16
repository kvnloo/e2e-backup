---
'@e2e-dev/core': patch
---

Add the optional `EngineSessionHandle.frameScope` hook so engines can verify a nested document and scope MCP test lines to it.

```ts
async frameScope(id, path, call) {
  if (!(await this.matchesDocument(id, path, call))) return undefined;
  return {
    wrap: (source) => this.inDocument(path, source),
    code: `screen.inDocument(${JSON.stringify(path)})`,
  };
}
```

See [Frame scope](https://e2e.com/docs/reference/engine#frame-scope).
