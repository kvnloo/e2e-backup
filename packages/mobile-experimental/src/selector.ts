import { EngineError } from '@e2e-dev/core/engine';
import { loadNativeDriver, type NativeMobileDriver } from './driver.ts';
import type { ProjectedNode } from './nodes.ts';
import type { MobilePlatform } from './options.ts';
import { parseChain } from './selector-chain.ts';
import type { Envelope, RawNode } from './wire.ts';

export type CompiledSelector = (entries: readonly ProjectedNode[]) => ProjectedNode[];

export type SelectorEngine = Pick<NativeMobileDriver, 'parseSelector' | 'matchSelector'>;

let native: SelectorEngine | null | undefined;

function nativeSelectors(): SelectorEngine | null {
  if (native !== undefined) return native;
  try {
    native = loadNativeDriver();
  } catch {
    native = null;
  }
  return native;
}

function accepted<T>(raw: string, answer: Envelope<T>): T {
  if (answer.ok) return answer.value;
  throw invalidSelector(raw, answer.error.message);
}

function invalidSelector(raw: string, problem: string): EngineError {
  const text = problem.startsWith('invalid selector') ? problem : `invalid selector ${JSON.stringify(raw)}: ${problem}`;
  return new EngineError('ENGINE_FAILURE', text, { retryable: false });
}

function positions(raw: string, platform: MobilePlatform, engine: SelectorEngine | null): (nodes: readonly RawNode[]) => readonly number[] {
  if (engine !== null) {
    accepted(raw, engine.parseSelector(raw));
    return (nodes) => accepted(raw, engine.matchSelector(raw, nodes, platform));
  }
  try {
    const chain = parseChain(raw);
    return (nodes) => chain(nodes, platform);
  } catch (cause) {
    throw invalidSelector(raw, (cause as Error).message);
  }
}

export function compileSelector(raw: string, platform: MobilePlatform, engine: SelectorEngine | null = nativeSelectors()): CompiledSelector {
  const match = positions(raw, platform, engine);
  return (entries) => match(entries.map((entry) => entry.raw)).flatMap((position) => entries[position] ?? []);
}
