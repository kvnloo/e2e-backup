/** An attempt whose code destructures no fixture that needs the engine starts no worker and opens no handle. */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defineEngine, type EngineStartOptions, type EngineWorker } from '@e2e-dev/core/lib/engine/index';
import { web } from '@e2e-dev/web';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { engineConfig } from '../helpers/fixture-config.ts';
import { resultByTitle, runProject } from '../helpers/run-project.ts';

/** The web engine, counting the runs it prepares, the workers it starts, and the handles they open; `prepare` replaces its own. */
function countedWeb(prepare?: () => Promise<never>) {
  const engine = web();
  const counts = { prepares: 0, starts: 0, opens: 0 };
  const counted = defineEngine({
    name: engine.name,
    version: engine.version,
    platform: engine.platform,
    async prepare() {
      counts.prepares += 1;
      if (prepare !== undefined) return await prepare();
      return {};
    },
    async start(options: EngineStartOptions<unknown>): Promise<EngineWorker> {
      counts.starts += 1;
      const worker = await engine.start(options as never);
      return {
        open: (openOptions) => {
          counts.opens += 1;
          return worker.open(openOptions);
        },
        dispose: (disposeOptions) => worker.dispose(disposeOptions),
      };
    },
  });
  return { engine: counted, counts };
}

describe('lazy engine launch', () => {
  let server: Server;
  let url: string;
  beforeAll(async () => {
    server = createServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('never starts the web engine or opens a handle for a test that destructures only request', async () => {
    const { engine, counts } = countedWeb();
    const file = `import { test, expect } from 'e2e';

test('calls the API', async ({ request }) => {
  const response = await request.get(${JSON.stringify(url)} + '/health');
  expect(await response.json()).toEqual({ ok: true });
});
`;
    const { outcome } = await runProject({ 'tests/api.e2e.ts': file }, { config: { targets: [{ name: 'web', engine, app: { url } }] } });
    expect(outcome.report.run.errors).toEqual([]);
    expect(resultByTitle(outcome, 'calls the API').status).toBe('passed');
    expect(counts).toEqual({ prepares: 0, starts: 0, opens: 0 });
  });

  it('prepares no engine for a run whose tests only destructure request, so a prepare that would fail never runs', async () => {
    // Stands in for a device engine with nothing free to lease.
    const { engine, counts } = countedWeb(() => Promise.reject(new Error('no devices available')));
    const file = `import { test, expect } from 'e2e';

test('calls the API', async ({ request }) => {
  const response = await request.get(${JSON.stringify(url)} + '/health');
  expect(await response.json()).toEqual({ ok: true });
});
`;
    const { outcome } = await runProject({ 'tests/api.e2e.ts': file }, { config: { targets: [{ name: 'web', engine, app: { url } }] } });
    expect(outcome.report.run.errors).toEqual([]);
    expect(resultByTitle(outcome, 'calls the API').status).toBe('passed');
    expect(counts).toEqual({ prepares: 0, starts: 0, opens: 0 });

    // The same engine prepares, and fails the run, once a test reads the screen.
    const screenFile = `import { test } from 'e2e';

test('reads the screen', async ({ screen }) => void screen);
`;
    const failing = await runProject({ 'tests/ui.e2e.ts': screenFile }, { config: { targets: [{ name: 'web', engine, app: { url } }] } });
    expect(failing.outcome.report.run.errors.map((error) => error.message).join('\n')).toContain('no devices available');
    expect(counts.prepares).toBe(1);
  });

  it('launches for code that destructures an engine fixture: the body, a hook, or a fixture the test sets up', async () => {
    const support = `import { test as base } from 'e2e';
export const test = base.extend<{ page: unknown }>({
  page: async ({ screen }, use) => use(screen),
});
`;
    const file = `import { test } from './support.ts';

test('reads nothing', async ({ request }) => void 0);
test('reads screen', async ({ screen }) => void screen);
test('sets up a fixture that reads screen', async ({ page }) => void 0);
test.describe('hooked', () => {
  test.beforeEach(async ({ app }) => void app);
  test('runs after a hook that reads app', async () => void 0);
});
`;
    const fake = createFakeEngine();
    const { outcome } = await runProject({ 'tests/support.ts': support, 'tests/a.e2e.ts': file }, { config: engineConfig(fake.engine) });
    expect(outcome.report.run.errors).toEqual([]);
    for (const title of ['reads nothing', 'reads screen', 'sets up a fixture that reads screen', 'runs after a hook that reads app']) {
      expect(resultByTitle(outcome, title).status, title).toBe('passed');
    }
    // One worker, and a handle for each of the three tests whose code destructures an engine fixture.
    expect(fake.starts).toHaveLength(1);
    expect(fake.opens).toHaveLength(3);
  });
});
