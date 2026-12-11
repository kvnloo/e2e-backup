---
'@e2e-dev/web': patch
---

A web action that times out in `scrollIntoView` or an element screenshot names its timeout in whole milliseconds, `Timeout 1623ms exceeded`, instead of `Timeout 1622.4099999999999ms exceeded`.
