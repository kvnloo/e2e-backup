/**
 * A page's one screencast on the Playwright surface, shared by the attempt's
 * video and its live frames. Playwright runs one `page.screencast` per page,
 * so both ride the same one: a recording always takes frames too, and a
 * stream that joins it reads them at the recording's size; frames alone run
 * at the reader's ceiling and rate. A recording that starts or ends under a
 * running stream restarts the screencast, since Playwright fixes a
 * screencast's settings when it starts.
 */

import type { Page } from 'playwright-core';
import type { EngineFrame, EngineFramesOptions, ViewportSize } from '@e2e-dev/core/engine';
import { fitLongSide, LiveFrames, liveFrame } from './frames.ts';
import { currentViewport } from './support.ts';
import type { AttemptVideo } from './video.ts';

const STREAM_QUALITY = 80;

/** What Playwright hands `onFrame`. */
interface ScreencastFrame {
  readonly data: Buffer;
  readonly timestamp: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
}

/** The video's claim on a page's screencast: where its file goes, and what it learns of each frame. */
interface ScreencastRecording {
  readonly path: string;
  readonly size: ViewportSize;
  readonly quality?: number | undefined;
  frame(): void;
}

/** Live frames' claim on a page's screencast. */
interface ScreencastStream {
  readonly longSide: number | undefined;
  readonly fps: number | undefined;
  frame(frame: EngineFrame): void;
  error(cause: unknown): void;
}

const screencasts = new WeakMap<Page, PageScreencast>();

/** The screencast of `page`. */
export function screencastOf(page: Page): PageScreencast {
  let screencast = screencasts.get(page);
  if (screencast === undefined) {
    screencast = new PageScreencast(page);
    screencasts.set(page, screencast);
  }
  return screencast;
}

/** One page's screencast: started, restarted and stopped as the recording and the stream come and go, one change at a time. */
class PageScreencast {
  private recording: ScreencastRecording | undefined;
  private stream: ScreencastStream | undefined;
  /** Who the running screencast was started for. */
  private running: ScreencastRecording | ScreencastStream | undefined;
  /** The newest frame of the running screencast, for a stream that joins it on a page that may not paint again. */
  private last: ScreencastFrame | undefined;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly page: Page) {}

  /** Records the page; throws when the screencast cannot start, and a running stream goes on. */
  record(recording: ScreencastRecording): Promise<void> {
    this.recording = recording;
    return this.inTurn(async () => {
      try {
        await this.apply();
      } catch (cause) {
        if (this.recording === recording) this.recording = undefined;
        await this.apply().catch(() => undefined);
        throw cause;
      }
    });
  }

  /**
   * Ends the recording and writes its file, throwing only what its own stop
   * threw; the stream, if any, restarts at its own settings after, and a
   * failed restart errors its frames.
   */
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

  /** Joins live frames to the page, at once on the newest frame a running screencast has; `settle` starts one if none runs. */
  attach(stream: ScreencastStream): void {
    this.stream = stream;
    const last = this.last;
    if (this.running !== undefined && last !== undefined) deliver(stream, last);
  }

  /** Stops handing frames to `stream` at once; `settle` stops a screencast no one holds. */
  detach(stream: ScreencastStream): void {
    if (this.stream === stream) this.stream = undefined;
  }

  /** Brings the screencast in line with who holds it. */
  settle(): Promise<void> {
    return this.inTurn(() => this.apply());
  }

  private inTurn(work: () => Promise<void>): Promise<void> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Throws only what a recording's own start or stop threw. */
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
      // Playwright takes whole frames per second only.
      const fps = wanted.fps === undefined ? {} : { fps: Math.max(1, Math.ceil(wanted.fps)) };
      await this.page.screencast.start({ size, quality: STREAM_QUALITY, ...fps, onFrame });
    }
    this.running = wanted;
  }

  /** Stops the running screencast; throws only what a recording's stop threw. */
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

/** Hands `stream` a Playwright frame, sized from its header and scaled to the CSS viewport it shows. */
function deliver(stream: ScreencastStream, { data, viewportWidth, timestamp }: ScreencastFrame): void {
  const frame = liveFrame(data, viewportWidth, Math.round(timestamp));
  if (frame !== undefined) stream.frame(frame);
}

/** The attempt's video and its live frames, told of each change of the shown page together. */
export interface FramedVideo extends AttemptVideo {
  /** Streams the shown page; `signal` aborts a start that takes too long. */
  startFrames(options: EngineFramesOptions, signal?: AbortSignal): Promise<void>;
  stopFrames(): Promise<void>;
  /** Forgets the stream as the session closes. */
  closeFrames(): void;
}

/** `video` with live frames that follow the shown page, onto the screencast the video left or started. */
export function withLiveFrames(video: AttemptVideo): FramedVideo {
  const frames = new LiveFrames<Page, ScreencastStream>({
    holderOf: screencastOf,
    stream: ({ maxFps, maxLongSide }, sink) => ({ longSide: maxLongSide, fps: maxFps, frame: sink.frame, error: sink.error }),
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
  };
}
