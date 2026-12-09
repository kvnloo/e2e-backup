---
'e2e': patch
'@e2e-dev/core': patch
---

For engine authors: `SemanticNode.childrenOutOfView` says how many children an engine left out of a node because they lie wholly out of view, such as the rows of a long list scrolled away. The agent's screen shows the count on the node's line, `(1125 more out of view)`, so a model does not take the rows listed for the whole list. `@e2e-dev/desktop` sets it on a long list's node.
