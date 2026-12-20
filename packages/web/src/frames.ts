/**
 * What both browser paths share for live frames: the JPEG size read from its
 * header, the frame size a stream asks for, the frame core receives, and the
 * stream that follows the shown page from one page's screencast to the next.
 */

import { raceAbort, type EngineFrame, type EngineFramesOptions, type ViewportSize } from '@e2e-dev/core/engine';

/**
 * `size` scaled down to fit `longSide`, never up, or kept without one, in
 * even whole pixels of at least 2: Playwright clears a screencast size's
 * lowest bit, so an odd side loses a pixel and a side of 1 becomes 0.
 */
export function fitLongSide(size: ViewportSize, longSide: number | undefined): ViewportSize {
  const ratio = longSide === undefined ? 1 : Math.min(1, longSide / Math.max(size.width, size.height));
  const even = (side: number): number => Math.max(2, Math.floor((side * ratio) / 2) * 2);
  return { width: even(size.width), height: even(size.height) };
}

/**
 * The frame core receives for `jpeg`, a capture of a viewport `cssWidth` CSS
 * pixels wide presented at `timestamp`; undefined for bytes that are no
 * JPEG or a viewport of no width. The bytes are copied, so the frame owns
 * them whatever buffer pool or encoder shares the source.
 */
export function liveFrame(jpeg: Uint8Array, cssWidth: number, timestamp: number): EngineFrame | undefined {
  const size = jpegSize(jpeg);
  if (size === undefined || !(cssWidth > 0)) return undefined;
  return {
    data: new Uint8Array(jpeg),
    mediaType: 'image/jpeg',
    width: size.width,
    height: size.height,
    scale: size.width / cssWidth,
    timestamp: Number.isFinite(timestamp) && timestamp > 0 ? timestamp : Date.now(),
  };
}

/** Start of Frame markers: C0 through CF, except DHT (C4), JPG (C8) and DAC (CC), which share the range. */
const START_OF_FRAME = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

/** The pixel size in a JPEG's Start of Frame segment, read without decoding the image. */
function jpegSize(jpeg: Uint8Array): ViewportSize | undefined {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return undefined;
  const view = new DataView(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
  let offset = 2;
  while (offset + 4 <= jpeg.length) {
    if (jpeg[offset] !== 0xff) return undefined;
    const marker = jpeg[offset + 1]!;
    // Fill bytes before a marker.
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return undefined;
    const length = view.getUint16(offset + 2);
    if (length < 2) return undefined;
    if (START_OF_FRAME.has(marker)) {
      if (offset + 9 > jpeg.length) return undefined;
      const height = view.getUint16(offset + 5);
      const width = view.getUint16(offset + 7);
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    offset += 2 + length;
  }
  return undefined;
}

/** One page's shared screencast, as live frames hold it. */
export interface FrameHolder<S> {
  /** Joins `stream`, handing it the newest frame a running screencast has. */
  attach(stream: S): void;
  /** Stops handing frames to `stream` at once. */
  detach(stream: S): void;
  /** Brings the screencast in line with who holds it; throws when it cannot start. */
  settle(): Promise<void>;
}

/** Where a stream's screencast hands its frames, and a failure that ends them. */
export interface FrameSink {
  frame(frame: EngineFrame): void;
  /** The screencast stopped for good and cannot restart. */
  error(cause: unknown): void;
}

/** What `LiveFrames` needs of one browser path. */
export interface LiveFramesParts<K, S> {
  /** The screencast of page `key`. */
  holderOf(key: K): FrameHolder<S>;
  /** The claim a stream asking `options` puts on a screencast, handing what it has to `sink`. */
  stream(options: Pick<EngineFramesOptions, 'maxFps' | 'maxLongSide'>, sink: FrameSink): S;
  /** The page `key` closed: its screencast went with it. */
  gone?(key: K): void;
}

/**
 * Live frames of whichever page is shown. Each change of the shown page
 * (`follow`) moves the stream after the video moved its own, so a page
 * switch never starts a screencast only to restart it at the video's
 * settings, and a failed move never fails the page change.
 */
export class LiveFrames<K extends object, S> {
  private stream: S | undefined;
  /** Tells the stream's reader its cached frame shows a page no longer shown. */
  private clearShown: (() => void) | undefined;
  private target: K | undefined;
  private attached: { readonly key: K; readonly stream: S } | undefined;
  /** Pages whose holders changed since the last `settle`. */
  private readonly touched = new Set<K>();

  constructor(private readonly parts: LiveFramesParts<K, S>) {}

  /** Shows `target` once `work` moved the video; `gone` when the page shown so far closed. */
  async follow(target: K | undefined, work: () => Promise<void>, gone = false): Promise<void> {
    if (this.target !== undefined && this.target !== target) {
      if (gone) this.parts.gone?.(this.target);
      this.clearShown?.();
    }
    this.target = target;
    this.move();
    try {
      await work();
    } finally {
      await this.settle();
    }
  }

  /**
   * Streams the shown page, or the next page shown when none is yet. Throws
   * when its screencast cannot start or `signal` aborts first; either way no
   * capture of this stream is left running.
   */
  async start({ maxFps, maxLongSide, onFrame, onClear, onError }: EngineFramesOptions, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const stream: S = this.parts.stream(
      { maxFps, maxLongSide },
      {
        frame: (frame) => {
          if (this.stream === stream) onFrame(frame);
        },
        error: (cause) => {
          if (this.stream === stream) onError?.(cause);
        },
      },
    );
    this.stream = stream;
    this.clearShown = onClear;
    this.move();
    const key = this.attached?.key;
    if (key !== undefined) this.touched.delete(key);
    const others = this.settle();
    try {
      if (key !== undefined) {
        const starting = this.parts.holderOf(key).settle();
        await (signal === undefined ? starting : raceAbort(starting, signal, 'starting live frames'));
      }
    } catch (cause) {
      const rollback = this.stream === stream ? this.stop() : Promise.resolve();
      // An aborted caller returns at once; the stop still runs after the start it queued behind.
      if (signal?.aborted !== true) await Promise.all([others, rollback]);
      throw cause;
    }
    await others;
  }

  /** Stops the stream: no frame reaches its reader from here on. */
  stop(): Promise<void> {
    this.stream = undefined;
    this.clearShown = undefined;
    this.move();
    return this.settle();
  }

  /** Forgets the stream on a session that closes with its pages. */
  close(): void {
    this.stream = undefined;
    this.clearShown = undefined;
    this.move();
    this.touched.clear();
  }

  /** Applies every change since the last call; a page that cannot stream is skipped. */
  private async settle(): Promise<void> {
    const touched = [...this.touched];
    this.touched.clear();
    await Promise.all(touched.map((key) => this.parts.holderOf(key).settle().catch(() => undefined)));
  }

  private move(): void {
    const { stream, target } = this;
    const want = stream === undefined || target === undefined ? undefined : { key: target, stream };
    const had = this.attached;
    if (had?.key === want?.key && had?.stream === want?.stream) return;
    if (had !== undefined) {
      this.parts.holderOf(had.key).detach(had.stream);
      this.touched.add(had.key);
    }
    if (want !== undefined) {
      this.parts.holderOf(want.key).attach(want.stream);
      this.touched.add(want.key);
    }
    this.attached = want;
  }
}
