/**
 * A page's one screencast, shared by the attempt's video and its live frames.
 * Chromium runs one `Page.startScreencast` per page, so both ride the same
 * one: the video's settings while it records, the reader's size ceiling
 * while frames run alone. Every paint is sent, so a page's last paint before
 * it goes still always arrives; core paces a reader to its rate. A frame is
 * acknowledged once the video's encoder took it, or at once without a video,
 * so Chromium paces itself to the slower of the two.
 */

import type { Protocol } from 'devtools-protocol';
import { withTimeout, type EngineFrame } from '@e2e-dev/core/engine';
import { LiveFrames, liveFrame } from '../frames.ts';
import type { Session } from './cdp/connection.ts';

const CDP_TIMEOUT_MS = 2000;
const STREAM_QUALITY = 80;

type ScreencastParams = Protocol.Page.StartScreencastRequest;

/** The video's claim on a page's screencast: its settings, and an encoder that resolves once it took a frame. */
interface ScreencastVideo {
  readonly params: ScreencastParams;
  frame(jpeg: Buffer): Promise<void>;
}

/** Live frames' claim on a page's screencast. */
interface ScreencastStream {
  readonly params: ScreencastParams;
  frame(frame: EngineFrame): void;
  error(cause: unknown): void;
}

/** A closed or hung page must not hold up a tab switch or the encoder's finalizing. */
function bounded<T>(answer: Promise<T>): Promise<T> {
  return withTimeout(answer, CDP_TIMEOUT_MS, () => new Error('Chromium did not answer a screencast command'));
}

const screencasts = new WeakMap<Session, PageScreencast>();

/** The screencast of the page `session` drives. */
export function sessionScreencast(session: Session): PageScreencast {
  let screencast = screencasts.get(session);
  if (screencast === undefined) {
    screencast = new PageScreencast(session);
    screencasts.set(session, screencast);
  }
  return screencast;
}

/** A decoded frame of the page: its JPEG, the CSS width of the viewport it shows, and when it was painted. */
interface Shot {
  readonly jpeg: Buffer;
  readonly cssWidth: number;
  readonly timestamp: number;
}

/** A running screencast: its settings, its listener, and the video it was started for. */
interface Running {
  readonly key: string;
  off: () => void;
  video: ScreencastVideo | undefined;
}

/** One page's screencast: started, restarted and stopped as the video and the stream come and go, one change at a time. */
class PageScreencast {
  private video: ScreencastVideo | undefined;
  private stream: ScreencastStream | undefined;
  private running: Running | undefined;
  /** The newest frame of the running screencast, for a stream that joins it on a page that may not paint again. */
  private last: Shot | undefined;
  /** The page closed: nothing is sent to it again. */
  private gone = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly session: Session) {}

  /** Records the page; throws when the screencast cannot start, and a running stream goes on. */
  record(video: ScreencastVideo): Promise<void> {
    this.video = video;
    return this.inTurn(async () => {
      try {
        await this.apply();
      } catch (cause) {
        if (this.video === video) this.video = undefined;
        await this.apply().catch(() => undefined);
        throw cause;
      }
    });
  }

  /** Ends the recording; the stream, if any, goes on at its own settings, and a failed restart errors its frames. `gone` for a page that closed. */
  unrecord(gone: boolean): Promise<void> {
    if (gone) this.markGone();
    this.video = undefined;
    return this.inTurn(() => this.apply().catch((cause: unknown) => this.stream?.error(cause)));
  }

  /**
   * Keeps `jpeg`, a still the video took of a page showing `cssWidth` CSS
   * pixels, as the newest frame, so a stream that joins a page that never
   * paints again still gets one.
   */
  seed(jpeg: Buffer, cssWidth: number): void {
    const timestamp = Date.now();
    const frame = liveFrame(jpeg, cssWidth, timestamp);
    if (this.running === undefined || frame === undefined) return;
    const hadLast = this.last !== undefined;
    this.last = { jpeg, cssWidth, timestamp };
    if (!hadLast && this.stream !== undefined) this.stream.frame(frame);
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

  /** The page closed: the screencast went with it. */
  markGone(): void {
    this.gone = true;
    this.running?.off();
    this.running = undefined;
    this.last = undefined;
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

  private async apply(): Promise<void> {
    const video = this.gone ? undefined : this.video;
    const params = this.gone ? undefined : (video ?? this.stream)?.params;
    const key = params === undefined ? undefined : JSON.stringify(params);
    if (key === this.running?.key) {
      // The same settings serve a new holder: its frames already come at its size.
      if (this.running !== undefined) this.running.video = video;
      return;
    }
    const running = this.running;
    if (running !== undefined) {
      this.running = undefined;
      this.last = undefined;
      running.off();
      await bounded(this.session.send('Page.stopScreencast')).catch(() => undefined);
    }
    if (params === undefined || key === undefined) return;
    const started: Running = { key, off: () => undefined, video };
    started.off = this.session.on('Page.screencastFrame', (event) => this.frame(event, started));
    try {
      await bounded(this.session.send('Page.startScreencast', params));
    } catch (cause) {
      started.off();
      void this.session.send('Page.stopScreencast').catch(() => undefined);
      throw cause;
    }
    this.running = started;
  }

  /** Takes one paint of the screencast `started` began; only a video it was started for encodes it, at that video's size. */
  private frame(event: Protocol.Page.ScreencastFrameEvent, started: Running): void {
    const { data, metadata, sessionId } = event;
    const shot: Shot = {
      jpeg: Buffer.from(data, 'base64'),
      cssWidth: metadata.deviceWidth,
      timestamp: metadata.timestamp === undefined ? Date.now() : Math.round(metadata.timestamp * 1000),
    };
    this.last = shot;
    const { stream } = this;
    const video = started.video !== undefined && started.video === this.video ? started.video : undefined;
    if (stream !== undefined) deliver(stream, shot);
    const taken = video?.frame(shot.jpeg);
    // Waiting for the encoder before acknowledging bounds its queue when ffmpeg falls behind.
    void Promise.resolve(taken)
      .then(() => this.session.send('Page.screencastFrameAck', { sessionId }))
      .catch(() => undefined);
  }
}

/** Hands `stream` a frame of the page, sized from its header and scaled to the CSS viewport it shows. */
function deliver(stream: ScreencastStream, { jpeg, cssWidth, timestamp }: Shot): void {
  const frame = liveFrame(jpeg, cssWidth, timestamp);
  if (frame !== undefined) stream.frame(frame);
}

/** Live frames of whichever tab is shown, on the screencast its video uses when it records. */
export type ChromiumLiveFrames = LiveFrames<Session, ScreencastStream>;

/** Live frames that follow the shown tab across a handle's tabs. */
export function chromiumLiveFrames(): ChromiumLiveFrames {
  return new LiveFrames<Session, ScreencastStream>({
    holderOf: sessionScreencast,
    stream: ({ maxLongSide }, sink) => {
      const bounds = maxLongSide === undefined ? {} : { maxWidth: maxLongSide, maxHeight: maxLongSide };
      return { params: { format: 'jpeg', quality: STREAM_QUALITY, ...bounds }, frame: sink.frame, error: sink.error };
    },
    gone: (session) => sessionScreencast(session).markGone(),
  });
}
