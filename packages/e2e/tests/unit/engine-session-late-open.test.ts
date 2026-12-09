import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { defineEngine, type EngineDisposable, type EngineOpenOptions } from '@e2e-dev/core/lib/engine/index';
import { createEngineSession } from '@e2e-dev/core/lib/engine/session';

const call = { signal: new AbortController().signal, timeoutMs: 1_000, origin: 'test' } as const;

/** An engine whose `open` waits for `release`, and a log of each handle's dispose. */
function heldOpen() {
  const disposed: string[] = [];
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const engine = defineEngine({
    name: 'held',
    version: '1.0.0',
    spiVersion: 2,
    platform: 'fake',
    async start() {
      return {
        async open(_options: EngineOpenOptions): Promise<EngineDisposable> {
          await released;
          return { dispose: async () => void disposed.push('handle') };
        },
        async dispose() {},
      };
    },
  });
  return { engine, disposed, release };
}

describe('a handle that opens after its session closed', () => {
  it('is disposed by the open itself, which fails, since no one else holds it', async () => {
    const { engine, disposed, release } = heldOpen();
    const worker = await engine.start({ app: { declared: {} }, projectRoot: process.cwd(), headed: false, signal: call.signal, onNotice: () => undefined });
    const { session, open } = createEngineSession({ engine, targetName: 'web', artifactsDir: tmpdir() });
    const opening = open(worker, { signal: new AbortController().signal }).then(() => 'opened', (cause: unknown) => cause);
    await session.close(call);
    expect(disposed).toEqual([]);
    release();
    expect(await opening).toMatchObject({ code: 'INVALID_STATE', message: 'the session on target "web" closed while its handle was opening' });
    expect(disposed).toEqual(['handle']);
    await session.close(call);
    expect(disposed).toEqual(['handle']);
  });

  it('is kept when only its signal aborted, so the caller closes it and sees a failed dispose', async () => {
    const { engine, disposed, release } = heldOpen();
    const worker = await engine.start({ app: { declared: {} }, projectRoot: process.cwd(), headed: false, signal: call.signal, onNotice: () => undefined });
    const { session, open } = createEngineSession({ engine, targetName: 'web', artifactsDir: tmpdir() });
    const controller = new AbortController();
    const opening = open(worker, { signal: controller.signal });
    controller.abort();
    release();
    await opening;
    expect(disposed).toEqual([]);
    await session.close(call);
    expect(disposed).toEqual(['handle']);
  });
});
