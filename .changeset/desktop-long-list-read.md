---
'@e2e-dev/desktop': patch
---

On macOS, a window with a very long table or list, such as Activity Monitor's process list, now reads whole for what it shows: its toolbar, column headers, search field, and the rows on screen. Before, a read stopped at 8,000 elements partway through the rows, left out what came after the table, withheld screenshots, and failed every locator with `NODE_STALE`. In a list, table, or outline of more than 100 items, the items out of view are read last. An observation leaves them out. A locator reads them while the 8,000-element budget lasts. In a window too large for that, `getByRole` and locators with `{ visible: true }` answer as usual, since they never match an item out of view, and `getByText`, `getByTestId`, and other locators that could match an item left out keep retrying.
