/**
 * Compile-time assertions on `defineEngine` inference. Never executed: `tsc`
 * (the package `typecheck` script) is the test, and every `@ts-expect-error`
 * below must stay necessary.
 */

import { launch } from '../../src/core/launch.ts';
import { defineEngine, type EngineCall, type EngineDisposable, type EngineHandle } from '../../src/engine/index.ts';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <T extends true>(): T | undefined => undefined;

interface PageHandle extends EngineDisposable {
  readonly page: string;
}

interface Lease {
  readonly endpoint: string;
}

const page = (): PageHandle => ({ page: 'p', dispose: async () => undefined });

// `prepare` present: `WorkerData` comes from its `workers`, `Handle` from `start().open()`.
const prepared = defineEngine({
  name: 'typed',
  version: '1.0.0',
  spiVersion: 2,
  platform: 'web',
  prepare: async (): Promise<{ readonly workers: readonly Lease[] }> => ({ workers: [{ endpoint: 'ws://lease' }] }),
  async start({ worker }) {
    assertType<Equal<typeof worker, Lease | undefined>>();
    return { open: async () => page(), dispose: async () => undefined };
  },
  async back(handle, call) {
    assertType<Equal<typeof handle, PageHandle>>();
    assertType<Equal<typeof call, EngineCall>>();
  },
  extend: (handle) => ({ context: { pageName: (): string => handle.page } }),
});
assertType<Equal<typeof prepared, EngineHandle<PageHandle, Lease, 'web', { pageName: () => string }>>>();

// `prepare` omitted: there is no worker entry to read.
const bare = defineEngine({
  name: 'bare',
  version: '1.0.0',
  spiVersion: 2,
  platform: 'ios',
  async start({ worker }) {
    assertType<Equal<typeof worker, undefined>>();
    return { open: async () => page(), dispose: async () => undefined };
  },
  async restart(handle) {
    assertType<Equal<typeof handle, PageHandle>>();
  },
});
assertType<Equal<typeof bare, EngineHandle<PageHandle, undefined, 'ios', {}>>>();

// Any engine is an erased `EngineHandle`, as a target's `engine` holds it.
const erased: readonly EngineHandle[] = [prepared, bare];
void erased;

// `launch` types a session's `context` with the members the engine adds.
export async function launched(): Promise<void> {
  const host = await launch(prepared);
  const session = await host.newSession();
  assertType<Equal<ReturnType<typeof session.context.pageName>, string>>();
  // @ts-expect-error: the engine adds no such member
  session.context.missing();
  // Each member is on the session too, the deprecated alias of the context's.
  assertType<Equal<typeof session.pageName, typeof session.context.pageName>>();
  // @ts-expect-error: the engine adds no such member, on the session either
  session.missing();
}

defineEngine({
  name: 'broken',
  version: '1.0.0',
  spiVersion: 2,
  platform: 'web',
  start: async () => ({ open: async () => page(), dispose: async () => undefined }),
  // @ts-expect-error: `EngineCall` is the last parameter, never the handle's place
  back: async (_call: EngineCall, _handle: PageHandle) => undefined,
});
