/**
 * Recording a video of the app's windows with `screen.startRecording()` and
 * `screen.stopRecording()`: what the video shows, and how a recording ends
 * when the encoder, the page, or the main process stops answering.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, it, vi, type TestContext } from 'vitest';
import type { RecordedVideo } from '@e2e-dev/core';
import { expect } from 'e2e';
import { dataUrl, launchApp } from './app.ts';

/** Whether a window whose frames a test reads is shown: Windows captures nothing of a hidden one, and Linux draws on a virtual display. Hidden on macOS, where a shown one would take the developer's screen. */
const SHOWN = process.platform !== 'darwin';

/**
 * How long a test keeps a window on screen before the app hides it. A window
 * hidden the moment it loaded can have drawn nothing yet, and a capture of
 * one sometimes never returns on Windows and Linux: a gap of its own, which
 * these tests leave out.
 */
const SHOWN_MS = 1000;

/** The ffmpeg that decodes a video's frames for a check: the one `E2E_FFMPEG_PATH` names, else the one on the PATH. */
const FFMPEG = [process.env['E2E_FFMPEG_PATH'], 'ffmpeg'].find((candidate) => candidate !== undefined && spawnSync(candidate, ['-version']).status === 0);

const page = (title: string, colour: string) => JSON.stringify(dataUrl(`<title>${title}</title><body style="margin:0;background:${colour}">`));

const TWO_WINDOWS = `app.whenReady().then(async () => {
  await new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL(${page('One', 'rgb(255,0,0)')});
  await new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL(${page('Two', 'rgb(0,0,255)')});
});`;

const folders: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();

  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

/** A new folder of the test's own, removed after it. */
function newFolder(): string {
  const created = mkdtempSync(path.join(tmpdir(), 'e2e-electron-video-'));
  folders.push(created);

  return created;
}

/** Lets a recording run for `ms`, the length of the video it makes. */
async function record(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** The file of the one video a recording made. */
function fileOf(videos: readonly RecordedVideo[]): string {
  expect(videos).toHaveLength(1);

  const [video] = videos;

  if (video === undefined || !('path' in video)) {
    throw new Error('the recording made no video file');
  }

  return video.path;
}

/** The video files under `directory`. */
function videosIn(directory: string): string[] {
  return readdirSync(directory, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.webm'));
}

/** Each frame of a video as one averaged colour. Skips the test when no ffmpeg can decode it. */
function frameColours(file: string, skip: TestContext['skip']): (readonly [number, number, number])[] {
  if (FFMPEG === undefined) {
    skip('no ffmpeg to decode the video\'s frames: set E2E_FFMPEG_PATH or put ffmpeg on the PATH');
  }

  const { stdout, status } = spawnSync(FFMPEG, ['-v', 'error', '-i', file, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 16 * 1024 * 1024 });

  expect(status).toBe(0);

  const frames: (readonly [number, number, number])[] = [];

  for (let at = 0; at + 2 < stdout.length; at += 3) {
    const [red = 0, green = 0, blue = 0] = stdout.subarray(at, at + 3);
    frames.push([red, green, blue]);
  }

  return frames;
}

describe('video', () => {
  it('records the active window, and the next one made active, into one video', async ({ skip }) => {
    await using context = await launchApp(TWO_WINDOWS);
    await context.app.open();
    const two = await context.waitForScreen({ title: 'Two' });

    await context.screen.startRecording();
    await record(400);
    await two.activate();
    await record(400);
    const file = fileOf(await context.screen.stopRecording());
    const frames = frameColours(file, skip);

    expect(frames.length).toBeGreaterThan(20);

    const [first] = frames;
    const last = frames.at(-1);

    expect(first?.[0]).toBeGreaterThan(180);
    expect(first?.[2]).toBeLessThan(80);
    expect(last?.[0]).toBeLessThan(80);
    expect(last?.[2]).toBeGreaterThan(180);
  });

  it('records a window the app hid', async ({ skip }) => {
    const blinking = '<body style="margin:0;background:rgb(255,0,0)"><script>let blue = false; setInterval(() => { blue = !blue; document.body.style.background = blue ? "rgb(0,0,255)" : "rgb(255,0,0)"; }, 100)</script>';
    await using context = await launchApp(`app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 });
  await window.loadURL(${JSON.stringify(dataUrl(blinking))});
  setTimeout(() => window.hide(), ${SHOWN_MS});
});`);
    await context.app.open();

    await expect.poll(() => context.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((window) => window.isVisible())), { timeout: 10_000 }).toEqual([false]);

    await context.screen.startRecording();
    await record(1500);
    const frames = frameColours(fileOf(await context.screen.stopRecording()), skip);

    // The page turns blue and back while it is hidden: a recording of a window that stopped drawing would hold one colour.
    expect(frames.some(([red, , blue]) => red > 180 && blue < 80)).toBe(true);
    expect(frames.some(([red, , blue]) => red < 80 && blue > 180)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('fails a recording, and keeps no file, when the encoder fails before writing video', async () => {
    const artifacts = newFolder();
    // An encoder that opens its output, as ffmpeg does before it reads a frame, and then fails.
    const failing = path.join(newFolder(), 'failing-ffmpeg.sh');
    writeFileSync(failing, '#!/bin/sh\nfor output; do :; done\n: > "$output"\ncat > /dev/null\nexit 23\n', { mode: 0o755 });
    vi.stubEnv('E2E_FFMPEG_PATH', failing);

    await using context = await launchApp(TWO_WINDOWS, { artifactsDir: artifacts });
    await context.app.open();

    await context.screen.startRecording();
    await record(300);

    await expect(context.screen.stopRecording()).rejects.toThrow(/exited with 23/);
    expect(videosIn(artifacts)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('ends a recording in its close time when the encoder stops reading', async () => {
    // Noise, redrawn every frame: each JPEG is large, so the encoder's input pipe fills in a moment.
    const noise = '<body style="margin:0"><canvas width="600" height="400"></canvas><script>const c = document.querySelector("canvas").getContext("2d"); const image = c.createImageData(600, 400); setInterval(() => { for (let i = 0; i < image.data.length; i += 1) image.data[i] = Math.random() * 256; c.putImageData(image, 0, 0); }, 30)</script>';
    // An encoder that never reads a frame: its input pipe fills, and a write waits on it for good.
    const stuck = path.join(newFolder(), 'stuck-ffmpeg.sh');
    writeFileSync(stuck, '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
    vi.stubEnv('E2E_FFMPEG_PATH', stuck);

    await using context = await launchApp(`app.whenReady().then(() => new BrowserWindow({ show: ${SHOWN}, width: 600, height: 400 }).loadURL(${JSON.stringify(dataUrl(noise))}));`);
    await context.app.open();

    await context.screen.startRecording();
    await record(2000);
    const started = Date.now();

    await expect(context.screen.stopRecording()).rejects.toThrow(/could not be finalized: ffmpeg was killed/);
    expect(Date.now() - started).toBeLessThan(14_000);
  });

  it('ends a recording of a window whose page never yields, with no video', async () => {
    const artifacts = newFolder();
    await using context = await launchApp(TWO_WINDOWS, { artifactsDir: artifacts });
    await context.app.open();

    // The page says it is busy from inside the loop's own script, so the recording starts only once the page has stopped answering.
    void context.screen.evaluate(() => {
      console.log('busy');

      while (true) {
        // A page that never yields.
      }
    }).catch(() => undefined);
    await expect.poll(async () => (await context.app.logs.snapshot()).map((entry) => entry.text)).toContain('busy');

    await context.screen.startRecording();
    await record(300);
    const started = Date.now();

    await expect(context.screen.stopRecording()).rejects.toThrow(/nothing was shown while recording/);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(videosIn(artifacts)).toEqual([]);
  });

  it('ends a recording in its close time while the main process is busy', async () => {
    const marker = path.join(newFolder(), 'busy');
    // The main process runs the browser's DevTools handlers: while it is busy, no window answers the end of its screencast.
    await using context = await launchApp(`${TWO_WINDOWS}
app.on('block', (marker) => {
  require('node:fs').writeFileSync(marker, '');
  const end = Date.now() + 15_000;
  while (Date.now() < end);
});`);
    await context.app.open();

    await context.screen.startRecording();
    await record(500);
    void context.app.evaluate(({ app }, file) => {
      app.emit('block', file);
    }, marker).catch(() => undefined);
    await expect.poll(() => existsSync(marker)).toBe(true);
    const started = Date.now();

    expect(fileOf(await context.screen.stopRecording())).toMatch(/\.webm$/);
    expect(Date.now() - started).toBeLessThan(8000);
  });

  it('records nothing of a window that shows a file outside the app', async ({ skip }) => {
    const outside = path.join(newFolder(), 'outside.html');
    writeFileSync(outside, '<title>Outside</title><body style="margin:0;background:rgb(0,0,255)">');
    await using context = await launchApp(`app.whenReady().then(async () => {
  await new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL(${page('One', 'rgb(255,0,0)')});
  await new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadFile(${JSON.stringify(outside)});
});`);
    await context.app.open();

    await expect.poll(async () => (await context.screens()).length).toBe(2);
    const [, outsideScreen] = await context.screens();

    if (outsideScreen === undefined) {
      throw new Error('the window outside the app is not listed');
    }

    await context.screen.startRecording();
    await record(300);
    await outsideScreen.activate();
    await record(300);
    const frames = frameColours(fileOf(await context.screen.stopRecording()), skip);

    for (const [red, , blue] of frames) {
      expect(red).toBeGreaterThan(180);
      expect(blue).toBeLessThan(80);
    }

    await context.screen.startRecording();
    await record(300);

    await expect(context.screen.stopRecording()).rejects.toThrow(/nothing was shown while recording/);
  });
});
