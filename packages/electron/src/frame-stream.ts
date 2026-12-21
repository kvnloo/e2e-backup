import type { EngineFramesOptions, ViewportSize } from '@e2e-dev/core/engine';
import { answerWithin } from './budget.ts';
import type { PageTarget } from './page.ts';

const LAYOUT_MS = 2_000;
const MAX_CDP_DIMENSION = 2 ** 31 - 1;

interface Source {
  readonly page: PageTarget;
  readonly ready: Promise<void>;
  stop(): Promise<void>;
  sampled?: number;
}

export class FrameStream {
  private source: Source | undefined;
  private stopped = false;
  private offLoad: (() => void) | undefined;
  private readonly releasing = new Set<Promise<void>>();
  private readonly maxLongSide: number;

  constructor(
    private readonly options: EngineFramesOptions,
    private readonly allowed: (page: PageTarget) => boolean,
  ) {
    this.maxLongSide = Math.min(options.maxLongSide ?? MAX_CDP_DIMENSION, MAX_CDP_DIMENSION);
  }

  follow(page: PageTarget | undefined): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.source !== undefined && this.source.page === page) return this.source.ready;
    if (this.offLoad !== undefined) this.options.onClear?.();
    void this.detach().catch(() => undefined);
    if (page === undefined || page.isClosed()) return Promise.resolve();
    const cast = page.screencast.subscribe('streaming', {
      size: { width: this.maxLongSide, height: this.maxLongSide },
      allowed: this.allowed,
      consume: (jpeg, metadata) => {
        const timestamp = metadata.timestamp === undefined ? Date.now() : Math.round(metadata.timestamp * 1_000);
        this.publish(source, page.generation, jpeg, timestamp, metadata.deviceWidth);
      },
      error: (cause) => {
        if (!this.stopped && this.source === source) this.options.onError?.(cause);
      },
    });
    this.offLoad = page.on('load', () => {
      if (this.stopped) return;
      if (this.source === undefined) {
        void this.follow(page).catch(() => undefined);
        return;
      }
      void this.seed().catch(() => undefined);
    });
    const source: Source = {
      page,
      ready: cast.ready.catch((cause: unknown) => {
        if (this.source !== source) return this.source?.ready;
        this.source = undefined;
        void this.trackRelease(cast.stop()).catch(() => undefined);
        if (!page.isClosed() && !page.session.isDetached()) throw cause;
      }),
      stop: () => cast.stop(),
    };
    this.source = source;
    void this.seed().catch(() => undefined);
    return source.ready;
  }

  async seed(): Promise<void> {
    const source = this.source;
    if (source === undefined) return;
    await source.ready;
    const { generation } = source.page;
    if (source.sampled === generation || !this.current(source, generation)) return;
    const { page } = source;
    let jpeg = await page.screencast.snapshot(this.allowed);
    if (jpeg === undefined || source.sampled === generation || !this.current(source, generation)) return;
    const size = jpegSize(jpeg);
    if (size === undefined) return;
    const layout = await answerWithin(page.session.send('Page.getLayoutMetrics'), LAYOUT_MS);
    if (source.sampled === generation || !this.current(source, generation)) return;
    const viewport = layout?.cssVisualViewport;
    const longSide = Math.max(size.width, size.height);
    if (longSide > this.maxLongSide) {
      if (viewport === undefined || !(viewport.clientWidth > 0 && viewport.clientHeight > 0)) return;
      const { pageX, pageY, clientWidth, clientHeight, zoom = 1 } = viewport;
      jpeg = await page.screencast.snapshot(this.allowed, {
        x: pageX * zoom,
        y: pageY * zoom,
        width: clientWidth * zoom,
        height: clientHeight * zoom,
        scale: this.maxLongSide / longSide,
      });
    }
    if (jpeg !== undefined && source.sampled !== generation) this.publish(source, generation, jpeg, Date.now(), viewport?.clientWidth);
  }

  fail(cause: unknown): void {
    if (!this.stopped) this.options.onError?.(cause);
  }

  stop(): Promise<void> {
    this.stopped = true;
    return Promise.all([this.detach(), ...this.releasing]).then(() => undefined);
  }

  private detach(): Promise<void> {
    this.offLoad?.();
    this.offLoad = undefined;
    const source = this.source;
    this.source = undefined;
    if (source === undefined) return Promise.resolve();
    return this.trackRelease(source.stop());
  }

  private trackRelease(release: Promise<void>): Promise<void> {
    const tracked = release.finally(() => {
      this.releasing.delete(tracked);
    });
    this.releasing.add(tracked);
    return tracked;
  }

  private current(source: Source, generation: number): boolean {
    const { page } = source;
    return this.source === source && !page.isClosed() && page.generation === generation && this.allowed(page);
  }

  private publish(source: Source, generation: number, jpeg: Buffer, timestamp: number, logicalWidth = 0): void {
    if (!this.current(source, generation)) return;
    const size = jpegSize(jpeg);
    if (size === undefined) return;
    source.sampled = generation;
    const scale = logicalWidth > 0 ? size.width / logicalWidth : 1;
    this.options.onFrame({ data: new Uint8Array(jpeg), mediaType: 'image/jpeg', ...size, scale, timestamp });
  }
}

function jpegSize(jpeg: Buffer): ViewportSize | undefined {
  if (jpeg.length < 2 || jpeg.readUInt16BE(0) !== 0xffd8) return undefined;
  let offset = 2;
  while (jpeg[offset++] === 0xff) {
    while (jpeg[offset] === 0xff) offset += 1;
    const marker = jpeg[offset++];
    if (marker === undefined || marker === 0xda || marker === 0xd9 || offset + 2 > jpeg.length) break;
    const length = jpeg.readUInt16BE(offset);
    if (length < 2 || offset + length > jpeg.length) break;
    const imageSegment = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (imageSegment && length >= 7) {
      const height = jpeg.readUInt16BE(offset + 3);
      const width = jpeg.readUInt16BE(offset + 5);
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    offset += length;
  }
  return undefined;
}
