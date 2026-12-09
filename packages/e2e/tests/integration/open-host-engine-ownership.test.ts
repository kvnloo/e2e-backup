/** An engine handle is a definition: every host prepares and starts its own worker from it. */
import { describe, expect, it } from 'vitest';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { hostHarness, provisioned, sdkExpect } from '../helpers/open-host.ts';

describe('openHost: engine ownership', { timeout: 60_000 }, () => {
  const { host } = hostHarness();

  it('starts a fresh worker on the same engine after teardown despite a live session soft failure', async () => {
    const fake = createFakeEngine({ gadget: true });
    const pool = provisioned(fake);
    const opened = await host(pool.engine);
    await opened.openSession({ name: 'soft failure during host close' });
    sdkExpect.soft(1).toBe(2);
    expect(await opened.close()).toContainEqual(expect.objectContaining({ code: 'ASSERTION_FAILED' }));
    expect(fake.stats().disposes).toBe(1);
    const replacement = await host(pool.engine);
    const next = await replacement.openSession({ name: 'cleanly reacquired engine' });
    expect(await next.fixtures.context.gadget.poke('reused')).toBe('poked reused');
    expect(await replacement.close()).toEqual([]);
    expect(fake.stats()).toMatchObject({ starts: 2, disposes: 2 });
    expect(pool.prepares).toHaveLength(2);
    expect(pool.disposals).toHaveLength(2);
  });

  it('lets two live hosts share one engine, each on its own prepare and worker', async () => {
    const fake = createFakeEngine({ gadget: true });
    const pool = provisioned(fake);
    const first = await host(pool.engine);
    const second = await host(pool.engine);
    expect(pool.prepares).toHaveLength(2);
    expect(fake.stats()).toMatchObject({ starts: 2, opens: 0, disposes: 0 });
    // One session runs at a time in a process, whatever engine it is on: each host opens its own in turn.
    const one = await first.openSession({ name: 'first host' });
    expect(await one.fixtures.context.gadget.poke('one')).toBe('poked one');
    expect(await one.close()).toEqual([]);
    const two = await second.openSession({ name: 'second host' });
    expect(await two.fixtures.context.gadget.poke('two')).toBe('poked two');
    expect(await two.close()).toEqual([]);
    expect(fake.stats()).toMatchObject({ starts: 2, opens: 2, closes: 2, disposes: 0 });
    expect(await first.close()).toEqual([]);
    expect(await second.close()).toEqual([]);
    expect(pool.disposals).toHaveLength(2);
    expect(fake.stats()).toMatchObject({ starts: 2, closes: 2, disposes: 2 });
  });
});
