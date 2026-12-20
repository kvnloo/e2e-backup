---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
'@e2e-dev/desktop': patch
'@e2e-dev/mobile': patch
---

Add `screen.stream.frames()` to stream live JPEG frames of the active screen to a viewer beside the test, on the web, Electron, desktop, and mobile engines.

```ts
for await (const frame of screen.stream.frames({ maxFps: 15 })) {
  viewer.send(frame.data);
  if (viewer.closed) break;
}
```

Frames are unmasked, like video. See [screen.stream.frames](https://e2e.com/docs/reference/screen#screen-stream-frames).
