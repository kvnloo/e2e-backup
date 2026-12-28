import type { ActionTrace, TraceEntry } from './trace.ts';

export function opensWithNavigate(trace: ActionTrace): boolean {
  return trace.actions.find((action) => action.name !== 'tool' && action.name !== 'callTool' && action.name !== 'resize')?.name === 'navigate';
}

/**
 * The full miss vocabulary of the report. `retry` is assigned before any read:
 * outside `cache.strict`, a retry attempt records but never replays (a strict
 * retry replays and records nothing). `no-entry` and `invalid-entry` are
 * assigned by the store-read path, and `truncated` when the engine gives no
 * complete screen to replay against. This decision produces `wrong-context`.
 */
export type TraceReplayMissReason = 'retry' | 'no-entry' | 'invalid-entry' | 'truncated' | 'wrong-context';

export type TraceReplayDecision =
  | { readonly action: 'replay' }
  | { readonly action: 'miss'; readonly reason: 'wrong-context' };

export function decideTraceReplay(entry: TraceEntry, currentPath: string | undefined): TraceReplayDecision {
  const trace = entry.payload;
  if (opensWithNavigate(trace)) return { action: 'replay' };
  return trace.startPath !== undefined && trace.startPath === currentPath ? { action: 'replay' } : { action: 'miss', reason: 'wrong-context' };
}
