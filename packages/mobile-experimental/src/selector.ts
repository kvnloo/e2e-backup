import { EngineError } from '@e2e-dev/core/engine';
import type { ProjectedNode } from './nodes.ts';
import type { MobilePlatform } from './options.ts';
import { parseChain, type SelectorChain } from './selector-chain.ts';

export type CompiledSelector = (entries: readonly ProjectedNode[]) => ProjectedNode[];

export function compileSelector(raw: string, platform: MobilePlatform): CompiledSelector {
  const chain = parsed(raw);
  return (entries) => chain(entries.map((entry) => entry.raw), platform).flatMap((position) => entries[position] ?? []);
}

function parsed(raw: string): SelectorChain {
  try {
    return parseChain(raw);
  } catch (cause) {
    throw new EngineError('ENGINE_FAILURE', `invalid selector ${JSON.stringify(raw)}: ${(cause as Error).message}`, { retryable: false, cause });
  }
}
