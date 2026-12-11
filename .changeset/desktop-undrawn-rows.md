---
'@e2e-dev/desktop': minor
---

**Breaking:** on macOS, a row scrolled out of its list is now read without its content, so `getByText`, `getByTestId`, and a tap or `check` no longer reach text or a control inside it until the row is on screen. Bring it into view with `scrollUntilVisible` first; a tap used to scroll it into view itself. This applies to AppKit tables as well as SwiftUI lists. It keeps reads fast on a long list: a SwiftUI `List` on macOS 27.2 builds an off-screen row's content when it is read, at tens of milliseconds a row, so one read of a 200-row list took 2 to 10 seconds, and `expect` and `scrollUntilVisible` ran out of time on it. That read now takes about 150 ms. The row itself still reads, as hidden. [Visibility](https://e2e.com/docs/reference/desktop#visibility)
