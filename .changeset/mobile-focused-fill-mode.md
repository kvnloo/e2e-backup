---
'@e2e-dev/mobile': patch
---

Add `mobile({ fillMode: 'focused' })` for a row of one-character fields that moves focus to the next as each character lands, such as a verification code. `fill` used to send every character to the field the step named, so the code stayed in the first box. With `'focused'`, `fill` clears the field, presses it unless it then holds focus, and types the whole value at the focus in one command, 80 ms between characters, so the app moves focus between them. A `Secret` is still filled into its field by ref. A fill whose typing the step's timeout cannot cover, a value that starts with a node ref such as `@e12`, and a fill on a device leased from Revyl are refused before the field is cleared. The default, `'targeted'`, fills as before, and `clear` is the same in both modes.
