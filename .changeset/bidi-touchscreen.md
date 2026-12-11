---
"@e2e-dev/bidi": patch
---

Add `bidi({ touchscreen: true })` to emulate a touchscreen in Chromium.

Use it to test touch handlers over WebDriver BiDi. `tap()` and the other touch verbs send touch input, while `click()` and `dblclick()` stay mouse input. On Firefox, tests fail with `UNSUPPORTED_CAPABILITY`.

```ts
export default defineConfig({
  targets: [{ name: 'bidi', engine: bidi({ touchscreen: true }) }],
});
```

See [Emulate a touchscreen](https://e2e.com/docs/bidi#emulate-a-touchscreen).
