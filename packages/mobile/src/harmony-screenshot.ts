import { ConfigurationError, EngineError, type ViewportSize } from '@e2e-dev/core/engine';
import type { ProjectedSnapshot, RawNode } from './nodes.ts';
import type { Rect } from './support.ts';

export function harmonyDisplaySize(root: RawNode | undefined): ViewportSize | undefined {
  if (root?.parentIndex !== undefined || root?.rect?.x !== 0 || root.rect.y !== 0) return undefined;
  return root.rect;
}

export async function harmonyScreenshot(screen: ProjectedSnapshot, take: () => Promise<Uint8Array<ArrayBuffer>>): Promise<Uint8Array<ArrayBuffer>> {
  const display = harmonyDisplaySize(screen.index[0]?.raw);
  if (display === undefined) throw new ConfigurationError('POLICY_DENIED', 'the ArkUI snapshot has no display bounds, so the screenshot is withheld');
  const fields: Rect[] = [];
  for (const { node } of screen.index) {
    if (!node.states?.secure) continue;
    const rect = node.rect;
    if (!rect || rect.width <= 0 || rect.height <= 0 || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) {
      throw new ConfigurationError('POLICY_DENIED', 'an ArkUI input has no usable bounds, so the screenshot is withheld');
    }
    fields.push(rect);
  }
  const bytes = await take();
  try {
    const { decode, encode, readImageInfo } = await import('@swc/anyfiles-image');
    const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
    const info = await readImageInfo(bytes, { formats: [jpeg ? 'jpeg' : 'png'] });
    if (info.width !== display.width || info.height !== display.height) {
      throw new EngineError('ENGINE_FAILURE', 'the HarmonyOS screenshot does not match the display bounds, so it is withheld', { retryable: false });
    }
    if (!jpeg && fields.length === 0) return bytes;
    const image = await decode(bytes, { formats: [jpeg ? 'jpeg' : 'png'], orientation: 'ignore' });
    for (const rect of fields) {
      const left = Math.max(0, Math.floor(rect.x));
      const top = Math.max(0, Math.floor(rect.y));
      const right = Math.min(image.width, Math.ceil(rect.x + rect.width));
      const bottom = Math.min(image.height, Math.ceil(rect.y + rect.height));
      if (right <= left || bottom <= top) continue;
      const row = new Uint8Array((right - left) * 4);
      for (let i = 3; i < row.length; i += 4) row[i] = 255;
      for (let y = top; y < bottom; y += 1) image.data.set(row, (y * image.width + left) * 4);
    }
    return new Uint8Array(await encode(image, { format: 'png', filter: 'adaptive' }));
  } catch (cause) {
    if (cause instanceof EngineError) throw cause;
    throw new EngineError('ENGINE_FAILURE', 'could not prepare the HarmonyOS screenshot, so it is withheld', { retryable: false, cause });
  }
}
