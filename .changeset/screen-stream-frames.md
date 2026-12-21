---
'e2e': patch
'@e2e-dev/core': patch
'@e2e-dev/web': patch
'@e2e-dev/electron': patch
'@e2e-dev/desktop': patch
'@e2e-dev/mobile': patch
---

Add `screen.stream.frames()` and `screen.stream.video()` to stream the active screen live to a viewer beside the test, as JPEG frames or as H.264 chunks ready for WebCodecs, on the web, Electron, desktop, and mobile engines.

```ts
for await (const chunk of screen.stream.video({ codec: 'h264', maxFps: 15 })) {
  viewer.send(chunk);
  if (viewer.closed) break;
}
```

Both are unmasked, like video. On engines without a native H.264 encoder, `screen.stream.video()` needs `ffmpeg` built with libx264 on `PATH` or in `E2E_FFMPEG_PATH`. Local Android streams `screenrecord` output directly, without `ffmpeg`. See [screen.stream.frames](https://e2e.com/docs/reference/screen#screen-stream-frames) and [screen.stream.video](https://e2e.com/docs/reference/screen#screen-stream-video).
