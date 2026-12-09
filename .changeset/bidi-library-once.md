---
"@e2e-dev/bidi": patch
---

The BiDi engine sends its page library to each document once, not with every page call: a locate, an action, or an assertion poll no longer makes the browser compile 220 KB of script, so page calls are faster and use less CPU. The engine reaches the library through a protocol handle that page scripts cannot reach, and sends it again after a navigation.
