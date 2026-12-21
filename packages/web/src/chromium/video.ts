import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, openAsBlob, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { EngineError, withTimeout, type VideoSegment, type ViewportSize } from '@e2e-dev/core/engine';
import type { WebScreencastOptions } from '../options.ts';
import type { Session } from './cdp/connection.ts';
import type { Ffmpeg } from './ffmpeg.ts';
import { maskStartupError, recordMaskedFields } from './video-fields.ts';

const FPS = 25;
const FRAME_GRACE_MS = 1000;
const CLOSE_TIMEOUT_MS = 10_000;
const STDERR_TAIL = 2000;
const CDP_TIMEOUT_MS = 2000;

interface Segment {
  readonly session: Session;
  readonly encoder: FrameEncoder;
  readonly absolute: string;
  readonly startedAt: string;
  readonly capture: { off: () => void } | { stopMasked: Awaited<ReturnType<typeof recordMaskedFields>> };
}

function bounded<T>(answer: Promise<T>): Promise<T> {
  return withTimeout(answer, CDP_TIMEOUT_MS, () => new Error('Chromium did not answer a screencast command'));
}

export class VideoRecorder {
  private ffmpeg: string | undefined;
  private current: Segment | undefined;
  private switching: Promise<void> = Promise.resolve();
  private readonly deferred = new Set<() => Promise<void>>();
  private readonly finished: { absolute: string; startedAt: string }[] = [];
  private count = 0;
  private failure: Error | undefined;

  constructor(private readonly dir: string, private readonly binaries: Ffmpeg, private readonly options: WebScreencastOptions = {}) {}

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const pending = this.switching.then(work);
    this.switching = pending.then(() => undefined, () => undefined);
    return pending;
  }

  private async retryCleanup(): Promise<void> {
    for (const retry of this.deferred) {
      await retry();
      this.deferred.delete(retry);
    }
  }

  arm(session: Session | null, signal: AbortSignal = new AbortController().signal): Promise<void> {
    return this.enqueue(async () => {
      signal.throwIfAborted();
      if (this.options.maskFields) {
        await this.retryCleanup();
        if (this.ffmpeg === undefined && (this.failure || this.finished.length)) await this.discard();
      }
      try {
        this.ffmpeg ??= await this.binaries.ensure(process.env, signal);
        signal.throwIfAborted();
        if (session !== null) await this.begin(session, true);
        if (this.options.maskFields) signal.throwIfAborted();
      } catch (cause) {
        if (this.options.maskFields) await this.discard();
        throw cause;
      }
    });
  }

  pageOpened(session: Session): Promise<void> {
    return this.enqueue(() => this.begin(session));
  }

  pageClosing(): Promise<void> {
    return this.enqueue(() => this.end(false));
  }

  pageClosed(next?: Session): Promise<void> {
    return this.enqueue(async () => {
      await this.end(true);
      if (next !== undefined) await this.begin(next);
    });
  }

  private async snap(segment: Segment): Promise<void> {
    const screen = await bounded(segment.session.send('Page.captureScreenshot', { format: 'jpeg', quality: this.options.quality ?? 90 })).catch(() => undefined);
    if (screen !== undefined) void segment.encoder.frame(Buffer.from(screen.data, 'base64'));
  }

  private async begin(session: Session, starting = false): Promise<void> {
    if (this.ffmpeg === undefined || this.current?.session === session) return;
    await this.end(false);
    if (this.options.maskFields && this.failure) return;
    try {
      await this.startSegment(session, this.ffmpeg);
    } catch (cause) {
      if (!this.options.maskFields) throw cause;
      const failure = maskStartupError(session, cause);
      if (starting) throw failure;
      this.failure = failure;
    }
  }

  private async startSegment(session: Session, ffmpeg: string): Promise<void> {
    let size = this.options.size;
    if (size === undefined) {
      const { cssVisualViewport } = await bounded(session.send('Page.getLayoutMetrics'));
      size = { width: cssVisualViewport.clientWidth, height: cssVisualViewport.clientHeight };
    }
    const width = Math.max(2, Math.floor(size.width / 2) * 2);
    const height = Math.max(2, Math.floor(size.height / 2) * 2);
    mkdirSync(this.dir, { recursive: true });
    const absolute = path.join(this.dir, this.count === 0 ? 'video.webm' : `video-part${this.count + 1}.webm`);
    const encoder = new FrameEncoder(ffmpeg, { width, height }, absolute);
    if (this.options.maskFields) {
      const startedAt = new Date().toISOString();
      try {
        const masked = await recordMaskedFields(session, this.options.quality ?? 90, FPS, jpeg => encoder.frame(jpeg), this.deferred);
        this.count += 1;
        this.current = { session, encoder, absolute, startedAt, capture: { stopMasked: masked } };
      } catch (cause) {
        await this.abortEncoder(encoder);
        throw cause;
      }
      return;
    }
    const off = session.on('Page.screencastFrame', (frame) => {
      void encoder.frame(Buffer.from(frame.data, 'base64'))
        .then(() => session.send('Page.screencastFrameAck', { sessionId: frame.sessionId }))
        .catch(() => undefined);
    });
    const segment = { session, encoder, absolute, startedAt: new Date().toISOString(), capture: { off } };
    try {
      await bounded(session.send('Page.startScreencast', { format: 'jpeg', quality: this.options.quality ?? 90, maxWidth: width, maxHeight: height }));
    } catch (cause) {
      off();
      void session.send('Page.stopScreencast').catch(() => undefined);
      await encoder.abort();
      throw cause;
    }
    this.count += 1;
    this.current = segment;
    await this.snap(segment);
  }

  private async abortEncoder(encoder: FrameEncoder): Promise<void> {
    try {
      await encoder.abort();
    } catch (cause) {
      this.deferred.add(() => encoder.abort());
      throw cause;
    }
  }

  private async end(closed: boolean, discard = false): Promise<void> {
    const segment = this.current;
    this.current = undefined;
    if (segment === undefined) return;
    const { session, encoder, absolute, startedAt } = segment;
    if ('stopMasked' in segment.capture) {
      const failure = await segment.capture.stopMasked({ closed, discard });
      if (failure) this.failure ??= failure;
      if (failure || discard) return this.abortEncoder(encoder);
    } else {
      if (!closed && !discard) await this.snap(segment);
      segment.capture.off();
      if (!closed) await bounded(session.send('Page.stopScreencast')).catch(() => undefined);
    }
    if (discard) return encoder.abort();
    try {
      await encoder.close();
      if ((statSync(absolute, { throwIfNoEntry: false })?.size ?? 0) > 0) this.finished.push({ absolute, startedAt });
    } catch (cause) {
      this.failure ??= new EngineError('ENGINE_FAILURE', `video segment ${path.basename(absolute)} could not be finalized: ${cause instanceof Error ? cause.message : String(cause)}`, { retryable: false, cause });
      if (this.options.maskFields) return this.abortEncoder(encoder);
      rmSync(absolute, { force: true });
    }
  }

  private async readFinished(): Promise<VideoSegment[]> {
    const segments = this.options.maskFields ? this.finished : this.finished.splice(0);
    try {
      return await Promise.all(segments.map(async ({ absolute, startedAt }) => ({ data: await openAsBlob(absolute, { type: 'video/webm' }), startedAt })));
    } catch (cause) {
      if (!this.options.maskFields) throw cause;
      this.failure = new EngineError('ENGINE_FAILURE', 'Could not open a video segment.', { retryable: false, cause });
      return [];
    }
  }

  stop(signal?: AbortSignal, finalSession?: Session): Promise<VideoSegment[]> {
    return this.enqueue(async () => {
      const starting = this.options.maskFields && !this.current;
      if (starting) await this.retryCleanup();
      if (finalSession && !signal?.aborted) await this.begin(finalSession);
      this.ffmpeg = undefined;
      let files: VideoSegment[];
      try {
        await this.end(false, starting && signal?.aborted);
        files = this.failure || signal?.aborted ? [] : await this.readFinished();
        if (this.options.maskFields && this.failure) this.discardFinished();
      } catch (cause) {
        if (this.options.maskFields) this.failure ??= new EngineError('ENGINE_FAILURE', 'Video cleanup failed.', { retryable: false, cause });
        throw cause;
      }
      signal?.throwIfAborted();
      const failure = this.failure;
      if (failure) {
        if (!this.options.maskFields) throw failure;
        if (this.deferred.size) {
          throw new EngineError('ENGINE_FAILURE', `Video cleanup is incomplete. Retry stopping the recording. ${failure.message}`, { retryable: false, cause: failure });
        }
        this.failure = undefined;
        throw Object.assign(failure, { videoDiscarded: true });
      }
      this.finished.length = 0;
      return files;
    });
  }

  private discardFinished(): void {
    while (this.finished.length) {
      rmSync(this.finished.at(-1)!.absolute, { force: true });
      this.finished.pop();
    }
  }

  private async discard(): Promise<void> {
    this.ffmpeg = undefined;
    await this.end(false, true);
    this.discardFinished();
    this.failure = undefined;
  }

  abandon(_signal?: AbortSignal): Promise<void> {
    return this.enqueue(async () => {
      await this.discard();
      await this.retryCleanup();
    });
  }
}

class FrameEncoder {
  private readonly process: ChildProcess;
  private last: Buffer | undefined;
  private written = 0;
  private pending = 0;
  private readonly startedAt = performance.now();
  private writing: Promise<void> = Promise.resolve();
  private stderr = '';
  private failure: Error | undefined;
  private readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private readonly ticker: ReturnType<typeof setInterval>;

  constructor(
    ffmpeg: string,
    size: ViewportSize,
    private readonly output: string,
  ) {
    const { width, height } = size;
    const args = [
      '-loglevel', 'error',
      '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', 'pipe:0',
      '-y', '-an',
      '-c:v', 'libvpx-vp9', '-qmin', '0', '-qmax', '50', '-crf', '8', '-deadline', 'realtime', '-cpu-used', '8',
      '-b:v', '1M', '-row-mt', '1',
      '-vf', `scale=w='min(iw,${width})':h='min(ih,${height})':force_original_aspect_ratio=decrease,pad=${width}:${height}:0:0:gray,format=yuv420p`,
      output,
    ];
    this.process = spawn(ffmpeg, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    this.process.stderr?.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-STDERR_TAIL);
    });
    this.process.on('error', (cause) => {
      this.failure ??= cause;
    });
    this.process.stdin?.on('error', (cause) => {
      this.failure ??= cause;
    });
    this.exited = new Promise((resolve) => {
      this.process.once('error', () => resolve({ code: null, signal: null }));
      this.process.once('close', (code, signal) => resolve({ code, signal }));
    });
    this.ticker = setInterval(() => {
      if (this.pending === 0) this.fill(this.due(0));
    }, 1_000);
    this.ticker.unref();
    void this.exited.then(() => clearInterval(this.ticker));
  }

  frame(jpeg: Buffer): Promise<void> {
    const due = this.due(0);
    this.fill(due);
    if (this.written === due) this.write(jpeg);
    this.last = jpeg;
    return this.writing;
  }

  async close(): Promise<void> {
    clearInterval(this.ticker);
    if (this.last === undefined) {
      await this.abort();
      return;
    }
    const timer = setTimeout(() => this.kill(), CLOSE_TIMEOUT_MS);
    this.fill(this.due(FRAME_GRACE_MS));
    await Promise.race([this.writing, this.exited]);
    this.process.stdin?.end();
    const { code, signal } = await this.exited.finally(() => clearTimeout(timer));
    if (this.failure !== undefined) throw new Error(`ffmpeg failed: ${this.failure.message}`);
    if (code !== 0) throw new Error(`ffmpeg ${signal === null ? `exited with ${String(code)}` : `was killed (${signal})`}${this.stderr === '' ? '' : `: ${this.stderr.trim()}`}`);
  }

  kill(): void {
    clearInterval(this.ticker);
    this.process.kill('SIGKILL');
    this.process.stdin?.destroy();
  }

  async abort(): Promise<void> {
    clearInterval(this.ticker);
    this.process.kill('SIGKILL');
    await this.exited;
    rmSync(this.output, { force: true });
  }

  private due(aheadMs: number): number {
    return Math.floor(((performance.now() + aheadMs - this.startedAt) / 1000) * FPS);
  }

  private fill(due: number): void {
    if (this.last === undefined) return;
    while (this.written < due) this.write(this.last);
  }

  private write(jpeg: Buffer): void {
    this.written += 1;
    this.pending += 1;
    this.writing = this.writing.then(() => this.push(jpeg)).finally(() => {
      this.pending -= 1;
    });
  }

  private push(jpeg: Buffer): Promise<void> | undefined {
    const stdin = this.process.stdin;
    if (stdin === null || !stdin.writable || this.failure !== undefined) return undefined;
    if (stdin.write(jpeg)) return undefined;
    return new Promise((resolve) => {
      const done = (): void => {
        stdin.off('drain', done);
        stdin.off('close', done);
        resolve();
      };
      stdin.once('drain', done);
      stdin.once('close', done);
    });
  }
}
