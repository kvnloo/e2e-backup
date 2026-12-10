---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/web': patch
'@e2e-dev/bidi': patch
'@e2e-dev/electron': patch
---

An observation on web, bidi, and Electron reports the place of the tab or window it read, a background one or the first one too, instead of the focused one. A dialog nothing answered that opens while the page is observed fails the test again, and a busy background tab no longer slows every observation of the shown one by a second. An engine reports its tabs on `EngineSnapshot.tabs`; for one that declares `screens` and leaves it out, core lists the screens after the observation and throws any failure that listing surfaces.
