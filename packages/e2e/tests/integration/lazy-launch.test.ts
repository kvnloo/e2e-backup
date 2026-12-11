/** An attempt whose code destructures no fixture that needs the engine starts no worker and opens no handle. */

import { mkdirSync, mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch, type CoreContext } from '@e2e-dev/core';
import { createAgent, type StepExecutorContext } from '@e2e-dev/core/agent';
import { EngineError } from '@e2e-dev/core/engine';
import { defineEngine, type EngineStartOptions, type EngineWorker } from '@e2e-dev/core/lib/engine/index';
import { web } from '@e2e-dev/web';
import { createFakeEngine, FAKE_APP } from '../helpers/fake-engine.ts';
import { judgment } from '../helpers/fake-model.ts';
import { engineConfig } from '../helpers/fixture-config.ts';
import { resultByTitle, runProject } from '../helpers/run-project.ts';
import { createScriptedInstance, scriptedResult } from '../helpers/scripted-model.ts';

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

  it('spends none of an assertion\'s or an action\'s timeout on a cold launch', async () => {
    let launches = 0;
    // Each handle's `autoLaunch` takes far longer than the timeouts the test gives.
    const fake = createFakeEngine({
      autoLaunch: async () => {
        launches += 1;
        await new Promise((resolve) => setTimeout(resolve, 300));
      },
    });
    const file = `import { test, expect } from 'e2e';

test('asserts', async ({ screen }) => {
  await expect(screen.getByRole('button', { name: 'Submit' })).toBeVisible({ timeout: 50 });
});
test('acts', async ({ screen }) => {
  await screen.getByRole('button', { name: 'Submit' }).tap({ timeout: 50 });
});
`;
    const { outcome } = await runProject({ 'tests/a.e2e.ts': file }, { config: engineConfig(fake.engine) });
    expect(outcome.report.run.errors).toEqual([]);
    expect(resultByTitle(outcome, 'asserts').status).toBe('passed');
    expect(resultByTitle(outcome, 'acts').status).toBe('passed');
    expect(launches).toBe(2);
  });

  it('launches nothing to capture the failure evidence of an attempt that failed before its first screen call', async () => {
    let launches = 0;
    const fake = createFakeEngine({ artifacts: true, autoLaunch: () => void (launches += 1) });
    const file = `import { test } from 'e2e';

test('fails early', async ({ context }) => {
  void context;
  throw new Error('install rejected');
});
`;
    const { outcome } = await runProject({ 'tests/a.e2e.ts': file }, { config: engineConfig(fake.engine) });
    expect(resultByTitle(outcome, 'fails early').status).toBe('failed');
    expect(fake.opens).toHaveLength(1);
    expect(launches).toBe(0);
  });

  describe('on a context launch() opened', () => {
    const PROJECTS = path.join(import.meta.dirname, '..', 'tmp-projects');
    const cwd = (): string => {
      mkdirSync(PROJECTS, { recursive: true });
      return mkdtempSync(path.join(PROJECTS, 'lazy-launch-'));
    };
    /** A fake whose `autoLaunch` takes `launchMs`, with an engine step that launches the app, recording what it typed. */
    const slowLaunching = (launchMs: number) => {
      let launches = 0;
      const fake = createFakeEngine({
        artifacts: true,
        autoLaunch: async () => {
          launches += 1;
          await new Promise((resolve) => setTimeout(resolve, launchMs));
        },
        extend: (calls) => (_handle, step) => ({
          context: { typed: step({ name: 'context.typed', launches: true }, async (_call, text: string) => void calls.push(text)) },
        }),
      });
      return { fake, launches: () => launches };
    };
    type Typed = { readonly typed: (text: string) => Promise<void> };

    it('spends none of a step\'s, a read\'s, or a screenshot\'s timeout on a cold launch slower than it', async () => {
      const { fake, launches } = slowLaunching(200);
      // launch() bounds a cold launch by its one `timeout` too, so a launch budget apart from the action timeout takes a run's config.
      const file = `import { test } from 'e2e';

test('a launches step', async ({ context }) => {
  await (context as unknown as { typed(text: string): Promise<void> }).typed('hello');
});
test('count()', async ({ screen }) => {
  await screen.getByRole('button').count();
});
test('screen.screenshot()', async ({ screen }) => {
  await screen.screenshot('cold');
});
`;
      const { outcome } = await runProject({ 'tests/a.e2e.ts': file }, { config: engineConfig(fake.engine, { actionTimeout: 50, launchTimeout: 5_000 }) });
      expect(outcome.report.run.errors).toEqual([]);
      for (const title of ['a launches step', 'count()', 'screen.screenshot()']) expect(resultByTitle(outcome, title).status, title).toBe('passed');
      expect(launches()).toBe(3);
      expect(fake.extensionCalls).toEqual(['hello']);
    });

    it('spends none of an agent step\'s timeout on a cold launch slower than it', async () => {
      const judge = createScriptedInstance('fake', 'judge', async () => scriptedResult([{ type: 'text', text: JSON.stringify(judgment(true, 'it shows')) }], 'stop'));
      const done = { name: 'done', version: '1', runStep: async (step: StepExecutorContext) => { await step.observe(); return { status: 'passed' as const, summary: 'done' }; } };
      const calls: [string, (context: CoreContext) => Promise<unknown>][] = [
        ['agent.act', (context) => createAgent(context, { executor: done }).act('do it', { timeout: 100 })],
        ['agent.waitFor', (context) => createAgent(context, { model: judge }).waitFor('it shows', { timeout: 100 })],
        ['agent.assert', (context) => createAgent(context, { model: judge }).assert('it shows', { timeout: 100 })],
      ];
      for (const [api, call] of calls) {
        const { fake, launches } = slowLaunching(400);
        const context = await launch(fake.engine, { cwd: cwd(), app: FAKE_APP, timeout: 5_000 });
        try {
          await call(context);
          expect(launches(), api).toBe(1);
        } finally {
          await context.dispose();
        }
      }
    });

    it('cancels a launches step whose signal aborts during the launch, before its body runs', async () => {
      const { fake } = slowLaunching(300);
      const controller = new AbortController();
      // A launch budget past the launch's own length, so the abort and not the launch timeout ends it.
      const context = await launch(fake.engine, { cwd: cwd(), app: FAKE_APP, timeout: 1_000, signal: controller.signal });
      try {
        const typing = (context as unknown as Typed).typed('never');
        setTimeout(() => controller.abort(), 50);
        await expect(typing).rejects.toMatchObject({ code: 'CANCELLED' });
        await new Promise((resolve) => setTimeout(resolve, 350));
        expect(fake.extensionCalls).toEqual([]);
      } finally {
        await context.dispose().catch(() => undefined);
      }
    });

    it('fails with the INVALID_STATE an autoLaunch threw, without a second launch in the same operation', async () => {
      let launches = 0;
      const fake = createFakeEngine({
        autoLaunch: () => {
          launches += 1;
          throw new EngineError('INVALID_STATE', 'the simulator is shutting down', { retryable: false });
        },
      });
      const context = await launch(fake.engine, { cwd: cwd(), app: FAKE_APP, timeout: 1_000 });
      try {
        await expect(context.screen.getByRole('button').tap()).rejects.toThrow(/shutting down/);
        expect(launches).toBe(1);
        await expect(context.screen.getByRole('button').count()).rejects.toThrow(/shutting down/);
        expect(launches).toBe(2);
      } finally {
        await context.dispose();
      }
    });
  });
});
