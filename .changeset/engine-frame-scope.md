---
'@e2e-dev/core': patch
---

Add the optional `EngineSessionHandle.frameScope` hook so engines can verify a nested document and scope MCP test lines to it.

```ts
import type { EngineCall, EngineSessionHandle, LocatorExpression, SemanticNode } from '@e2e-dev/core/engine';

export async function probeInFrame(handle: EngineSessionHandle, node: SemanticNode, query: LocatorExpression, call: EngineCall) {
  if (!node.framePath?.length) return undefined;
  const scope = await handle.frameScope?.(node.ref.id, node.framePath, call);
  if (!scope) return undefined;
  return handle.locate?.(scope.wrap(query), call);
}
```

See [Frame scope](https://e2e.com/docs/reference/engine#frame-scope).
