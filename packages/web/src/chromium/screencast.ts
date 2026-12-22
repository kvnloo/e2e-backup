
import type { Protocol } from 'devtools-protocol';
import { withTimeout, type EngineFrame } from '@e2e-dev/core/engine';
import { LiveFrames, liveFrame } from '../frames.ts';
import type { Session } from './cdp/connection.ts';

const CDP_TIMEOUT_MS = 2000;
const STREAM_QUALITY = 80;

type ScreencastParams = Protocol.Page.StartScreencastRequest;

interface ScreencastVideo {
  readonly params: ScreencastParams;
  frame(jpeg: Buffer): Promise<void>;
}

interface ScreencastStream {
  readonly params: ScreencastParams;
  frame(frame: EngineFrame): void;
  error(cause: unknown): void;
}

function bounded<T>(answer: Promise<T>): Promise<T> {
  return withTimeout(answer, CDP_TIMEOUT_MS, () => new Error('Chromium did not answer a screencast command'));
}

const screencasts = new WeakMap<Session, PageScreencast>();

export function sessionScreencast(session: Session): PageScreencast {
  let screencast = screencasts.get(session);
  if (screencast === undefined) {
    screencast = new PageScreencast(session);
    screencasts.set(session, screencast);
  }
  return screencast;
}

interface Shot {
  readonly jpeg: Buffer;
  readonly cssWidth: number;
  readonly timestamp: number;
}

interface Running {
  readonly key: string;
  off: () => void;
  video: ScreencastVideo | undefined;
}

class PageScreencast {
  private video: ScreencastVideo | undefined;
  private stream: ScreencastStream | undefined;
  private running: Running | undefined;
  private last: Shot | undefined;
  private gone = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly session: Session) {}

  record(video: ScreencastVideo): Promise<void> {
    this.video = video;
    return this.inTurn(async () => {
      try {
        await this.apply();
      } catch (cause) {
        if (this.video === video) this.video = undefined;
        await this.apply().catch((error: unknown) => this.stream?.error(error));
        throw cause;
      }
    });
  }

  unrecord(gone: boolean): Promise<void> {
    if (gone) this.markGone();
    this.video = undefined;
    return this.inTurn(() => this.apply().catch((cause: unknown) => this.stream?.error(cause)));
  }

  seed(jpeg: Buffer, cssWidth: number): void {
    const timestamp = Date.now();
    const frame = liveFrame(jpeg, cssWidth, timestamp);
    if (this.running === undefined || frame === undefined) return;
    const hadLast = this.last !== undefined;
    this.last = { jpeg, cssWidth, timestamp };
    if (!hadLast && this.stream !== undefined) this.stream.frame(frame);
  }

  attach(stream: ScreencastStream): void {
    this.stream = stream;
    const last = this.last;
    if (this.running !== undefined && last !== undefined) deliver(stream, last);
  }

  detach(stream: ScreencastStream): void {
    if (this.stream === stream) this.stream = undefined;
  }

  markGone(): void {
    this.gone = true;
    this.running?.off();
    this.running = undefined;
    this.last = undefined;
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
    const video = this.gone ? undefined : this.video;
    const params = this.gone ? undefined : (video ?? this.stream)?.params;
    const key = params === undefined ? undefined : JSON.stringify(params);
    if (key === this.running?.key) {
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
    void Promise.resolve(taken)
      .then(() => this.session.send('Page.screencastFrameAck', { sessionId }))
      .catch(() => undefined);
  }
}

function deliver(stream: ScreencastStream, { jpeg, cssWidth, timestamp }: Shot): void {
  const frame = liveFrame(jpeg, cssWidth, timestamp);
  if (frame !== undefined) stream.frame(frame);
}

export type ChromiumLiveFrames = LiveFrames<Session, ScreencastStream>;

export function chromiumLiveFrames(): ChromiumLiveFrames {
  return new LiveFrames<Session, ScreencastStream>({
    holderOf: sessionScreencast,
    stream: ({ maxLongSide }, sink) => {
      const bounds = maxLongSide === undefined ? {} : { maxWidth: maxLongSide, maxHeight: maxLongSide };
      return {
        params: { format: 'jpeg', quality: STREAM_QUALITY, ...bounds },
        frame: (frame) => sink.frame(frame),
        error: (cause) => sink.error(cause),
      };
    },
    gone: (session) => sessionScreencast(session).markGone(),
  });
}
