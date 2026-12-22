
import { raceAbort, type EngineFrame, type EngineFramesOptions, type ViewportSize } from '@e2e-dev/core/engine';

export function fitLongSide(size: ViewportSize, longSide: number | undefined): ViewportSize {
  const ratio = longSide === undefined ? 1 : Math.min(1, longSide / Math.max(size.width, size.height));
  const even = (side: number): number => Math.max(2, Math.floor((side * ratio) / 2) * 2);
  return { width: even(size.width), height: even(size.height) };
}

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

const START_OF_FRAME = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function jpegSize(jpeg: Uint8Array): ViewportSize | undefined {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return undefined;
  const view = new DataView(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
  let offset = 2;
  while (offset + 4 <= jpeg.length) {
    if (jpeg[offset] !== 0xff) return undefined;
    const marker = jpeg[offset + 1]!;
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

export interface FrameHolder<S> {
  attach(stream: S): void;
  detach(stream: S): void;
  settle(): Promise<void>;
}

export interface FrameSink {
  frame(frame: EngineFrame): void;
  error(cause: unknown): void;
}

export interface LiveFramesParts<K, S> {
  holderOf(key: K): FrameHolder<S>;
  stream(options: Pick<EngineFramesOptions, 'maxFps' | 'maxLongSide'>, sink: FrameSink): S;
  gone?(key: K): void;
}

export class LiveFrames<K extends object, S> {
  private stream: S | undefined;
  private clearShown: (() => void) | undefined;
  private reportError: ((cause: unknown) => void) | undefined;
  private target: K | undefined;
  private attached: { readonly key: K; readonly stream: S } | undefined;
  private readonly touched = new Set<K>();

  constructor(private readonly parts: LiveFramesParts<K, S>) {}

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
    this.reportError = onError;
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
      if (signal?.aborted !== true) await Promise.all([others, rollback]);
      throw cause;
    }
    await others;
  }

  stop(): Promise<void> {
    this.stream = undefined;
    this.clearShown = undefined;
    this.reportError = undefined;
    this.move();
    return this.settle();
  }

  close(): void {
    this.stream = undefined;
    this.clearShown = undefined;
    this.reportError = undefined;
    this.move();
    this.touched.clear();
  }

  disconnect(cause: unknown): void {
    const previous = this.target;
    const clear = this.clearShown;
    const report = this.reportError;
    this.target = undefined;
    this.close();
    if (previous !== undefined) this.parts.gone?.(previous);
    clear?.();
    report?.(cause);
  }

  private async settle(): Promise<void> {
    const touched = [...this.touched];
    this.touched.clear();
    await Promise.all(
      touched.map((key) =>
        this.parts.holderOf(key).settle().catch((cause: unknown) => {
          if (this.attached?.key === key) this.reportError?.(cause);
        }),
      ),
    );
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
