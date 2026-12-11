---
'@e2e-dev/core': patch
'e2e': patch
---

Add `maskRegions` to `toHaveScreenshot` to paint over rectangles no locator reaches, such as part of a canvas. Regions are measured like `clip`, from the viewport, or from the page with `fullPage`.

```ts
await expect(screen).toHaveScreenshot('dashboard.png', {
  maskRegions: [{ x: 420, y: 120, width: 300, height: 180 }],
});
```

See [toHaveScreenshot](https://e2e.com/docs/reference/expect#tohavescreenshot).
