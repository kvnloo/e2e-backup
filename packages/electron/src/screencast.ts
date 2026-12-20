import { raceAbort, type ViewportSize } from '@e2e-dev/core/engine';
import type { Protocol } from 'devtools-protocol/types/protocol.js';
import { answerWithin } from './budget.ts';
import type { PageTarget } from './page.ts';

const JPEG_QUALITY = 90;
const SNAPSHOT_MS = 2_000;
const SKIP_FRAMES = 2 ** 31 - 1;
const DRAWING_SIZE = { width: 16, height: 16 };

type Allowed = (page: PageTarget) => boolean;
type Mode = 'drawing' | 'frames';
type ConsumerKind = 'recording' | 'streaming';

/** The active CDP cast and its frame listener. */
interface Cast {
  readonly mode: Mode;
  readonly size: ViewportSize;
  readonly ready: Promise<void>;
  readonly off: () => void;
}

/** A consumer's preferred size and the frames it can accept. */
interface Consumer {
  readonly size: ViewportSize;
  allowed(page: PageTarget): boolean;
  consume(jpeg: Buffer, metadata: Protocol.Page.ScreencastFrameMetadata): void | Promise<void>;
}

/** A consumer's claim on the shared cast, until it stops. */
interface Subscription {
  readonly ready: Promise<void>;
  stop(): Promise<void>;
}

/** The only owner of the page's CDP screencast. */
export class Screencast {
  private drawing = 0;
  private readonly consumers = new Map<ConsumerKind, Consumer>();
  private cast: Cast | undefined;
  private stopping: Promise<void> | undefined;

  constructor(private readonly page: PageTarget) {}

  /** Keeps hidden windows painting while a screenshot or gesture needs frames. */
  async keepDrawing(signal?: AbortSignal): Promise<() => void> {
    this.drawing += 1;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      signal?.removeEventListener('abort', release);
      this.drawing -= 1;
      void this.update().catch(() => undefined);
    };
    signal?.addEventListener('abort', release, { once: true });
    try {
      await (signal === undefined ? this.update() : raceAbort(() => this.update(), signal, 'start drawing'));
      return release;
    } catch (cause) {
      release();
      throw cause;
    }
  }

  /** Shares a JPEG screencast until this consumer stops. */
  subscribe(kind: ConsumerKind, consumer: Consumer): Subscription {
    this.consumers.set(kind, consumer);
    return {
      ready: this.update(),
      stop: () => {
        if (this.consumers.get(kind) === consumer) this.consumers.delete(kind);
        return this.update();
      },
    };
  }

  /** Captures a still window without publishing pixels from a document that changed during the capture. */
  async snapshot(allowed: Allowed, clip?: Protocol.Page.Viewport): Promise<Buffer | undefined> {
    const { page } = this;
    if (page.isClosed() || !allowed(page)) return undefined;
    const { generation } = page;
    const shot = await answerWithin(page.session.send('Page.captureScreenshot', { format: 'jpeg', quality: JPEG_QUALITY, ...(clip === undefined ? {} : { clip }) }), SNAPSHOT_MS);
    if (shot === undefined || page.isClosed() || page.generation !== generation || !allowed(page)) return undefined;
    return Buffer.from(shot.data, 'base64');
  }

  /** Applies the current holders' settings after any pending stop. */
  private update(): Promise<void> {
    const current = this.cast;
    const { session } = this.page;
    if (this.page.isClosed() || session.isDetached()) {
      current?.off();
      this.cast = undefined;
      return Promise.resolve();
    }
    if (this.stopping !== undefined) return this.stopping.then(() => this.update(), () => this.update());
    const frames = this.consumers.get('recording') ?? this.consumers.get('streaming');
    const drawing = this.drawing > 0 ? current?.mode ?? 'drawing' : undefined;
    const mode = frames === undefined ? drawing : 'frames';
    const size = frames?.size ?? current?.size ?? DRAWING_SIZE;
    if (current !== undefined) {
      if (current.mode === mode && current.size.width === size.width && current.size.height === size.height) return current.ready;
      this.stopping = session.send('Page.stopScreencast').catch((cause: unknown) => {
        if (!this.page.isClosed() && !session.isDetached()) throw cause;
      }).finally(() => {
        current.off();
        this.cast = undefined;
        this.stopping = undefined;
      });
      return this.stopping.then(() => this.update());
    }
    if (mode === undefined) return Promise.resolve();
    const off = session.on('Page.screencastFrame', (frame) => {
      if (this.cast === cast) void this.deliver(frame, cast).catch(() => undefined);
    });
    const options: Protocol.Page.StartScreencastRequest = {
      format: 'jpeg',
      maxWidth: size.width,
      maxHeight: size.height,
      ...(mode === 'frames' ? { quality: JPEG_QUALITY } : { quality: 1, everyNthFrame: SKIP_FRAMES }),
    };
    const ready = session.send('Page.startScreencast', options).then(() => undefined, (cause: unknown) => {
      off();
      if (this.cast === cast) this.cast = undefined;
      throw cause;
    });
    const cast: Cast = { mode, size, ready, off };
    this.cast = cast;
    return ready;
  }

  /** Acknowledges the frame once every consumer has taken it. */
  private async deliver(frame: Protocol.Page.ScreencastFrameEvent, cast: Cast): Promise<void> {
    if (cast.mode === 'frames' && this.stopping === undefined && !this.page.isClosed()) {
      let jpeg: Buffer | undefined;
      await Promise.allSettled([...this.consumers.values()].map(async (consumer) => {
        if (consumer.allowed(this.page)) await consumer.consume(jpeg ??= Buffer.from(frame.data, 'base64'), frame.metadata);
      }));
    }
    if (this.cast === cast) await this.page.session.send('Page.screencastFrameAck', { sessionId: frame.sessionId });
  }
}
