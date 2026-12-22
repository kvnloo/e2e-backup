
import type { Page } from 'playwright-core';
import type { EngineFrame, EngineFramesOptions, ViewportSize } from '@e2e-dev/core/engine';
import { fitLongSide, LiveFrames, liveFrame } from './frames.ts';
import { currentViewport } from './support.ts';
import type { AttemptVideo } from './video.ts';

const STREAM_QUALITY = 80;

interface ScreencastFrame {
  readonly data: Buffer;
  readonly timestamp: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
}

interface ScreencastRecording {
  readonly path: string;
  readonly size: ViewportSize;
  readonly quality?: number | undefined;
  frame(): void;
}

interface ScreencastStream {
  readonly longSide: number | undefined;
  readonly fps: number | undefined;
  frame(frame: EngineFrame): void;
  error(cause: unknown): void;
}

const screencasts = new WeakMap<Page, PageScreencast>();

export function screencastOf(page: Page): PageScreencast {
  let screencast = screencasts.get(page);
  if (screencast === undefined) {
    screencast = new PageScreencast(page);
    screencasts.set(page, screencast);
  }
  return screencast;
}

class PageScreencast {
  private recording: ScreencastRecording | undefined;
  private stream: ScreencastStream | undefined;
  private running: ScreencastRecording | ScreencastStream | undefined;
  private last: ScreencastFrame | undefined;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly page: Page) {}

  record(recording: ScreencastRecording): Promise<void> {
    this.recording = recording;
    return this.inTurn(async () => {
      try {
        await this.apply();
      } catch (cause) {
        if (this.recording === recording) this.recording = undefined;
        await this.apply().catch((error: unknown) => this.stream?.error(error));
        throw cause;
      }
    });
  }

  unrecord(): Promise<void> {
    return this.inTurn(async () => {
      this.recording = undefined;
      try {
        if (this.running !== undefined && 'path' in this.running) await this.halt();
      } finally {
        await this.apply().catch((cause: unknown) => this.stream?.error(cause));
      }
    });
  }

  attach(stream: ScreencastStream): void {
    this.stream = stream;
    const last = this.last;
    if (this.running !== undefined && last !== undefined) deliver(stream, last);
  }

  detach(stream: ScreencastStream): void {
    if (this.stream === stream) this.stream = undefined;
  }

  settle(): Promise<void> {
    return this.inTurn(() => this.apply());
  }

  private inTurn(work: () => Promise<void>): Promise<void> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async apply(): Promise<void> {
    const wanted = this.recording ?? this.stream;
    if (wanted === this.running) return;
    await this.halt();
    if (wanted === undefined) return;
    const onFrame = (frame: ScreencastFrame | undefined): void => this.frame(wanted, frame);
    if ('path' in wanted) {
      const { path, size, quality } = wanted;
      await this.page.screencast.start({ path, size, ...(quality === undefined ? {} : { quality }), onFrame });
    } else {
      const size = fitLongSide(await currentViewport(this.page), wanted.longSide);
      const fps = wanted.fps === undefined ? {} : { fps: Math.max(1, Math.ceil(wanted.fps)) };
      await this.page.screencast.start({ size, quality: STREAM_QUALITY, ...fps, onFrame });
    }
    this.running = wanted;
  }

  private async halt(): Promise<void> {
    const running = this.running;
    if (running === undefined) return;
    this.running = undefined;
    this.last = undefined;
    const stopping = this.page.screencast.stop();
    if ('path' in running) await stopping;
    else await stopping.catch(() => undefined);
  }

  private frame(startedFor: ScreencastRecording | ScreencastStream, frame: ScreencastFrame | undefined): void {
    if ('path' in startedFor && this.recording === startedFor) startedFor.frame();
    if (frame?.data === undefined) return;
    this.last = frame;
    if (this.stream !== undefined) deliver(this.stream, frame);
  }
}

function deliver(stream: ScreencastStream, { data, viewportWidth, timestamp }: ScreencastFrame): void {
  const frame = liveFrame(data, viewportWidth, Math.round(timestamp));
  if (frame !== undefined) stream.frame(frame);
}

export interface FramedVideo extends AttemptVideo {
  startFrames(options: EngineFramesOptions, signal?: AbortSignal): Promise<void>;
  stopFrames(): Promise<void>;
  closeFrames(): void;
  disconnectFrames(cause: unknown): void;
}

export function withLiveFrames(video: AttemptVideo): FramedVideo {
  const frames = new LiveFrames<Page, ScreencastStream>({
    holderOf: screencastOf,
    stream: ({ maxFps, maxLongSide }, sink) => ({
      longSide: maxLongSide,
      fps: maxFps,
      frame: (frame) => sink.frame(frame),
      error: (cause) => sink.error(cause),
    }),
  });
  return {
    arm: (page, signal) => video.arm(page, signal),
    pageOpened: (page) => frames.follow(page, () => video.pageOpened(page)),
    pageClosing: () => frames.follow(undefined, () => video.pageClosing()),
    pageClosed: () => frames.follow(undefined, () => video.pageClosed()),
    stop: (signal) => video.stop(signal),
    abandon: (signal) => video.abandon(signal),
    startFrames: (options, signal) => frames.start(options, signal),
    stopFrames: () => frames.stop(),
    closeFrames: () => frames.close(),
    disconnectFrames: (cause) => frames.disconnect(cause),
  };
}
