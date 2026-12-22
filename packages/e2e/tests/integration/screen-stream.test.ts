
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { resultByTitle, runProject, type FixtureProject, type RunOutcome } from '../helpers/run-project.ts';

const SUITE = `import { expect, test } from 'e2e';

/** Reads frames until \`count\` of them differ, checking each as it comes. */
async function readFrames(stream, count = 3) {
  const seen = new Set();
  let previous = 0;
  for await (const frame of stream) {
    expect([frame.data[0], frame.data[1], frame.mediaType, frame.redaction]).toEqual([0xff, 0xd8, 'image/jpeg', 'incomplete']);
    expect(frame.width > 0 && frame.height > 0 && frame.scale > 0).toBe(true);
    expect(frame.timestamp).toBeGreaterThanOrEqual(previous);
    previous = frame.timestamp;
    seen.add(Buffer.from(frame.data).toString('base64'));
    if (seen.size >= count) break;
  }
  expect(seen.size).toBe(count);
}

test('streams live frames', async ({ screen }) => {
  await screen.navigate('/animated');
  await readFrames(screen.stream.frames({ maxFps: 15, signal: AbortSignal.timeout(15_000) }));
  await screen.getByRole('button', { name: 'Pause' }).click();
  await expect(screen.getByRole('status', { name: 'State' })).toHaveText('paused');
});

test('streams live H.264 video Chromium decodes', async ({ screen }) => {
  await screen.navigate('/animated');
  const chunks = [];
  let config;
  let previous = 0;
  for await (const chunk of screen.stream.video({ codec: 'h264', maxFps: 15, maxLongSide: 640, bitrate: 1_000_000, keyframeIntervalMs: 1_000, signal: AbortSignal.timeout(15_000) })) {
    if (chunks.length === 0) {
      expect([chunk.type, chunk.redaction]).toEqual(['key', 'incomplete']);
      config = chunk.config;
      expect(config.codec).toMatch(/^avc1\\.[0-9A-F]{6}$/);
      expect(config.description[0]).toBe(1);
      expect(config.width > 0 && config.height > 0 && config.width <= 640 && config.scale > 0).toBe(true);
    }
    expect(chunk.redaction).toBe('incomplete');
    expect(chunk.data.byteLength).toBeGreaterThan(4);
    const view = new DataView(chunk.data.buffer, chunk.data.byteOffset, chunk.data.byteLength);
    let offset = 0;
    while (offset < chunk.data.byteLength) offset += 4 + view.getUint32(offset);
    expect(offset).toBe(chunk.data.byteLength);
    expect(chunk.timestamp).toBeGreaterThanOrEqual(previous);
    previous = chunk.timestamp;
    chunks.push(chunk);
    if (chunks.length >= 3 && chunks.some((seen) => seen.type === 'delta')) break;
  }
  const base64 = (bytes) => Buffer.from(bytes).toString('base64');
  const decoded = await screen.evaluate(async ({ config, chunks }) => {
    const bytes = (text) => Uint8Array.from(atob(text), (character) => character.charCodeAt(0));
    const frames = [];
    const errors = [];
    const decoder = new VideoDecoder({
      output(frame) {
        frames.push([frame.codedWidth, frame.codedHeight]);
        frame.close();
      },
      error(error) {
        errors.push(String(error));
      },
    });
    decoder.configure({ codec: config.codec, description: bytes(config.description), codedWidth: config.width, codedHeight: config.height });
    for (const chunk of chunks) decoder.decode(new EncodedVideoChunk({ type: chunk.type, timestamp: chunk.timestamp, data: bytes(chunk.data) }));
    await decoder.flush().catch((error) => errors.push(String(error)));
    return { frames, errors };
  }, {
    config: { codec: config.codec, description: base64(config.description), width: config.width, height: config.height },
    chunks: chunks.map((chunk) => ({ type: chunk.type, timestamp: (chunk.timestamp - chunks[0].timestamp) * 1000, data: base64(chunk.data) })),
  });
  expect(decoded).toEqual({ frames: chunks.map(() => [config.width, config.height]), errors: [] });
  await screen.getByRole('button', { name: 'Pause' }).click();
  await expect(screen.getByRole('status', { name: 'State' })).toHaveText('paused');
});

test('streams beside a recording', async ({ screen }) => {
  await screen.navigate('/animated');
  await screen.startRecording({ name: 'live' });
  await readFrames(screen.stream.frames({ maxFps: 15, signal: AbortSignal.timeout(15_000) }), 10);
  await screen.getByRole('button', { name: 'Pause' }).click();
  await expect(screen.getByRole('status', { name: 'State' })).toHaveText('paused');
  const videos = await screen.stopRecording();
  expect(videos).toHaveLength(1);
});
`;

const FFMPEG_SHA256: Readonly<Record<string, string>> = {
  'darwin-arm64': '8923876afa8db5585022d7860ec7e589af192f441c56793971276d450ed3bbfa',
  'darwin-x64': '929b375c1182d956c51f7ac25e0b2b0411fb01f6f407aa15c9758efeb4242106',
  'linux-x64': 'bfe8a8fc511530457b528c48d77b5737527b504a3797a9bc4866aeca69c2dffa',
  'linux-arm64': '754a678672298bc68156adff58aa7385a592c2b30b1d0ae8750c45c915c4bac0',
  'win32-x64': '8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77',
};

let ffmpeg = process.env['E2E_FFMPEG_PATH'] || 'ffmpeg';
const ffmpegEncoders = spawnSync(ffmpeg, ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout ?? '';
const onCi = process.env['CI'] === 'true';

async function ensureX264Ffmpeg(): Promise<string | undefined> {
  if (spawnSync(ffmpeg, ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout?.includes('libx264') === true) return ffmpeg;
  if (!onCi) return undefined;
  const key = `${process.platform}-${process.arch}`;
  const expected = FFMPEG_SHA256[key];
  if (expected === undefined) throw new Error(`no pinned ffmpeg build for ${key}`);
  const dir = path.join(tmpdir(), 'e2e-test-ffmpeg-b6.1.1');
  const target = path.join(dir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  if (!existsSync(target)) {
    mkdirSync(dir, { recursive: true });
    const response = await fetch(`https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-${key}.gz`);
    if (!response.ok) throw new Error(`ffmpeg download failed with ${String(response.status)}`);
    const compressed = Buffer.from(await response.arrayBuffer());
    const actual = createHash('sha256').update(compressed).digest('hex');
    if (actual !== expected) throw new Error(`ffmpeg checksum mismatch: expected ${expected}, got ${actual}`);
    const staging = `${target}.${String(process.pid)}.tmp`;
    writeFileSync(staging, gunzipSync(compressed));
    if (process.platform !== 'win32') chmodSync(staging, 0o755);
    renameSync(staging, target);
  }
  ffmpeg = target;
  return target;
}

function canvasChanges(file: string): number {
  const decoded = spawnSync(ffmpeg, ['-loglevel', 'error', '-i', file, '-vf', 'crop=40:40:40:40,scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { encoding: 'buffer' });
  expect(decoded.stderr.toString()).toBe('');
  const pixels = decoded.stdout;
  let changes = 0;
  for (let at = 3; at + 3 <= pixels.length; at += 3) {
    const distance = [0, 1, 2].reduce((sum, channel) => sum + Math.abs(pixels[at + channel]! - pixels[at - 3 + channel]!), 0);
    if (distance > 12) changes += 1;
  }
  return changes;
}

describe('screen.stream on Chromium', () => {
  let app: FixtureApp;
  let outcome: RunOutcome;
  let project: FixtureProject;
  const previousFfmpegPath = process.env['E2E_FFMPEG_PATH'];

  beforeAll(async () => {
    const resolvedFfmpeg = await ensureX264Ffmpeg();
    if (resolvedFfmpeg !== undefined) process.env['E2E_FFMPEG_PATH'] = resolvedFfmpeg;
    app = await startFixtureApp();
    ({ outcome, project } = await runProject(
      { 'tests/suite.e2e.ts': SUITE },
      { appUrl: app.url, config: { cache: 'off', video: 'off' } },
    ));
  }, 180_000);

  afterAll(async () => {
    if (previousFfmpegPath === undefined) delete process.env['E2E_FFMPEG_PATH'];
    else process.env['E2E_FFMPEG_PATH'] = previousFfmpegPath;
    project?.cleanup();
    await app?.close();
  });

  it('reads distinct JPEG frames of a repainting page, then acts on it', () => {
    const result = resultByTitle(outcome, 'streams live frames');
    expect(result.status, JSON.stringify(result.attempts[0]?.error)).toBe('passed');
  });

  it.skipIf(!/\blibx264\b/.test(ffmpegEncoders) && !onCi)('streams H.264 video that WebCodecs VideoDecoder decodes frame for frame, then acts on the page', () => {
    const result = resultByTitle(outcome, 'streams live H.264 video Chromium decodes');
    expect(result.status, JSON.stringify(result.attempts[0]?.error)).toBe('passed');
  });

  it.skipIf(ffmpegEncoders === '' && !onCi)('keeps the recording whole while a stream reads the same screencast', () => {
    const result = resultByTitle(outcome, 'streams beside a recording');
    expect(result.status, JSON.stringify(result.attempts[0]?.error)).toBe('passed');
    const attempt = result.attempts[0]!;
    expect(attempt.cleanup).toBe('complete');
    const videos = attempt.artifacts.filter((artifact) => artifact.kind === 'video');
    expect(videos.map((video) => video.path)).toEqual([expect.stringMatching(/recordings\/001-live\.webm$/)]);
    const file = path.join(project.dir, '.e2e', 'results', videos[0]!.path!);
    expect(existsSync(file)).toBe(true);
    expect(canvasChanges(file)).toBeGreaterThanOrEqual(5);
  });
});
