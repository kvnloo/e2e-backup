/**
 * `failOnAppError` through the runner: a test whose app threw an error
 * nothing caught fails with `APP_ERROR` when the config, its target, a group,
 * or the test turns it on, the narrowest winning, and a run that asks it of
 * an engine that reports no errors is refused before any test starts.
 */

import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defineEngine, type EngineAttemptContext, type EngineHandle } from '@e2e-dev/core/lib/engine/index';
import type { E2EConfig } from '../../src/index.ts';
import type { RunOutcome } from '../../src/run/runner.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { createProject, resultByTitle, runExisting, runProject, type FixtureProject } from '../helpers/run-project.ts';
import { snapshot } from '../helpers/snapshot.ts';

const sessionModule = new URL('../../dist/mcp/session.js', import.meta.url).href;
const { SessionHost } = (await import(sessionModule)) as typeof import('../../src/mcp/session.ts');
const resolveModule = new URL('../../dist/config/resolve-run.js', import.meta.url).href;
const { resolveConfig } = (await import(resolveModule)) as typeof import('../../src/config/resolve-run.ts');

const SECRET = 'tok-secret-4242';
const LATE_KEY = 'sk-late-provider-key-0123456789';

const SUITE = `import { test } from 'e2e';

test('passes on a quiet page', async ({ app }) => {
  await app.open('/quiet');
});

test('fails on a page that throws', async ({ app }) => {
  await app.open('/boom');
});

test('opts out', { failOnAppError: false }, async ({ app }) => {
  await app.open('/boom');
});

test.describe('group that opts out', { failOnAppError: false }, () => {
  test('inherits the group', async ({ app }) => {
    await app.open('/boom');
  });

  test('opts back in', { failOnAppError: true }, async ({ app }) => {
    await app.open('/boom');
  });
});

test('fails on an error in a context it made', async ({ app, context }) => {
  await app.open('/quiet');
  const made = await context.create({ name: 'made' });
  await made.app.open('/boom-made');
  await made.close();
});

test('fails on an error a context it left open throws as it closes', async ({ app, context }) => {
  await app.open('/quiet');
  const made = await context.create({ name: 'left-open' });
  await made.app.open('/throws-on-close');
});

test('keeps its own failure', async ({ app }) => {
  await app.open('/boom');
  throw new Error('the test failed first');
});

test('marked to fail', { fail: 'planted bug' }, async ({ app }) => {
  await app.open('/boom');
});

test('retries', { retries: 1 }, async ({ app }) => {
  globalThis.appErrorTries = (globalThis.appErrorTries ?? 0) + 1;
  await app.open(globalThis.appErrorTries === 1 ? '/boom' : '/quiet');
});

test('redacts a secret', async ({ app }) => {
  await app.open('/boom-secret');
});

test('redacts a key set after the error', async ({ app }) => {
  await app.open('/boom-late');
  process.env.OPENAI_API_KEY = '${LATE_KEY}';
});

test('counts every error', async ({ app }) => {
  await app.open('/boom-many');
});

test.describe('teardown', () => {
  test.afterEach(async ({ app }) => {
    await app.open('/boom-teardown');
  });

  test('counts an error in afterEach', async ({ app }) => {
    await app.open('/quiet');
  });
});

test.describe('members', { serial: true }, () => {
  test('member that opts out', { failOnAppError: false }, async ({ app }) => {
    await app.open('/boom-member');
  });

  test('member after it', async ({ app }) => {
    await app.open('/quiet');
  });

  test('member that throws', async ({ app }) => {
    await app.open('/boom-last');
  });
});
`;

/**
 * An engine whose app throws on every page under `/boom`, `atStart` times as
 * each attempt starts, and once as the attempt ends after `/throws-on-close`;
 * it hosts a context on a sibling of its own.
 */
function throwingEngine(options: { readonly errors?: boolean; readonly atStart?: number } = {}): EngineHandle {
  let current: EngineAttemptContext | undefined;
  let throwsOnClose = false;
  const thrown = (context: EngineAttemptContext | undefined, message: string): void => {
    context?.appLog({ source: 'error', level: 'error', text: message, error: { name: 'TypeError', message, stack: `TypeError: ${message}\n    at page (app.js:1:1)` } });
  };
  return defineEngine({
    name: 'throwing',
    version: '1.0.0',
    spiVersion: 1,
    platform: 'custom',
    errors: options.errors ?? true,
    observe: async () => snapshot([]),
    startAttempt: async (context) => {
      current = context;
      for (let index = 0; index < (options.atStart ?? 0); index += 1) {
        thrown(context, `error ${index}`);
      }
    },
    endAttempt: async () => {
      if (throwsOnClose) {
        thrown(current, 'thrown as it closed');
      }
      current = undefined;
    },
    session: {
      open: async (url) => {
        const { pathname } = new URL(url);
        if (pathname === '/throws-on-close') {
          throwsOnClose = true;
        }
        if (!pathname.startsWith('/boom')) {
          return;
        }

        const message = pathname === '/boom-secret' ? `leaked ${SECRET}` : pathname === '/boom-late' ? `leaked ${LATE_KEY}` : `failed ${pathname}`;
        const count = pathname === '/boom-many' ? 600 : 1;
        for (let index = 0; index < count; index += 1) {
          thrown(current, count === 1 ? message : `error ${index}`);
        }
      },
    },
    sibling: () => throwingEngine(options),
  });
}

interface Globals {
  appErrorTries?: number;
}
const globals = globalThis as Globals;

describe('failOnAppError in a run', { timeout: 120_000 }, () => {
  let project: FixtureProject;
  let outcome: RunOutcome;
  const providerKey = process.env.OPENAI_API_KEY;

  beforeAll(async () => {
    delete globals.appErrorTries;
    project = createProject({ 'tests/errors.e2e.ts': SUITE });
    outcome = await runExisting(project, {
      config: {
        targets: [{ name: 'throwing', engine: throwingEngine(), app: { url: 'http://127.0.0.1:4599' } }],
        failOnAppError: true,
        secrets: { token: SECRET },
        cache: 'off',
      },
    });
  }, 120_000);

  afterAll(() => {
    project?.cleanup();
    if (providerKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = providerKey;
    }
  });

  const status = (title: string): string => resultByTitle(outcome, title).status;
  const error = (title: string, attempt = 0) => resultByTitle(outcome, title).attempts[attempt]?.error;

  it('fails a test whose app threw, quoting the error, and passes one whose app did not', () => {
    expect(status('passes on a quiet page')).toBe('passed');
    expect(status('fails on a page that throws')).toBe('failed');
    expect(error('fails on a page that throws')).toMatchObject({
      code: 'APP_ERROR',
      category: 'test',
      message: 'the app threw an error nothing caught, and failOnAppError is on: "TypeError: failed /boom". Read them with app.errors, or set failOnAppError: false on a test that expects them',
    });
    assertValidReport(outcome.report);
  });

  it('lets a test or a group turn it off, and a test inside the group turn it back on', () => {
    expect(status('opts out')).toBe('passed');
    expect(status('inherits the group')).toBe('passed');
    expect(status('opts back in')).toBe('failed');
    expect(error('opts back in')?.code).toBe('APP_ERROR');
  });

  it('counts an error in a context the test made and closed', () => {
    expect(status('fails on an error in a context it made')).toBe('failed');
    expect(error('fails on an error in a context it made')?.message).toContain('"TypeError: failed /boom-made"');
  });

  it('counts an error a context the test left open throws as it closes', () => {
    expect(status('fails on an error a context it left open throws as it closes')).toBe('failed');
    expect(error('fails on an error a context it left open throws as it closes')?.message).toContain('"TypeError: thrown as it closed"');
  });

  it('keeps the failure the test met first', () => {
    expect(error('keeps its own failure')).toMatchObject({ code: 'ERROR', message: 'the test failed first' });
    expect(resultByTitle(outcome, 'keeps its own failure').attempts[0]?.secondaryErrors).toEqual([]);
  });

  it('passes a test marked to fail that failed for it', () => {
    const result = resultByTitle(outcome, 'marked to fail');
    expect(result.status).toBe('passed');
    expect(result.attempts[0]?.expectedFailure).toMatchObject({ reason: 'planted bug', error: { code: 'APP_ERROR' } });
  });

  it('retries an attempt it failed', () => {
    expect(status('retries')).toBe('flaky');
    expect(resultByTitle(outcome, 'retries').attempts.map((attempt) => attempt.error?.code)).toEqual(['APP_ERROR', undefined]);
  });

  it('redacts a configured secret and a provider key set after the error arrived', () => {
    const secret = error('redacts a secret')?.message ?? '';
    expect(secret).toContain('"TypeError: leaked <secret:token>"');
    expect(secret).not.toContain(SECRET);
    const late = error('redacts a key set after the error');
    expect(late?.code).toBe('APP_ERROR');
    expect(late?.message).toContain('"TypeError: leaked ');
    expect(late?.message).not.toContain(LATE_KEY);
  });

  it('counts every error, beyond the ones app.errors keeps, and quotes the first', () => {
    expect(error('counts every error')?.message).toBe(
      'the app threw 600 errors nothing caught, and failOnAppError is on: "TypeError: error 0"; "TypeError: error 1"; "TypeError: error 2"; and 597 more. Read them with app.errors, or set failOnAppError: false on a test that expects them',
    );
  });

  it('counts an error the app threw during afterEach', () => {
    expect(error('counts an error in afterEach')?.message).toContain('"TypeError: failed /boom-teardown"');
  });

  it('checks each serial group member on its own', () => {
    expect(status('member that opts out')).toBe('passed');
    expect(status('member after it')).toBe('passed');
    expect(status('member that throws')).toBe('failed');
    const members = outcome.report.run.serialGroups[0]?.attempts[0]?.members ?? [];
    expect(members.map((member) => member.error?.message)).toEqual([
      undefined,
      undefined,
      expect.stringContaining('"TypeError: failed /boom-last"'),
    ]);
  });
});

describe('failOnAppError on targets', { timeout: 120_000 }, () => {
  const TARGET_SUITE = `import { test } from 'e2e';

test('throws', async ({ app }) => {
  await app.open('/boom');
});

test('throws and opts out', { failOnAppError: false }, async ({ app }) => {
  await app.open('/boom');
});
`;

  it('is off unless asked, and a target\'s own wins over the config', async () => {
    const { outcome, project } = await runProject(
      { 'tests/errors.e2e.ts': TARGET_SUITE },
      {
        config: {
          targets: [
            { name: 'plain', engine: throwingEngine(), app: { url: 'http://127.0.0.1:4599' } },
            { name: 'strict', engine: throwingEngine(), app: { url: 'http://127.0.0.1:4599' }, failOnAppError: true },
            { name: 'lenient', engine: throwingEngine(), app: { url: 'http://127.0.0.1:4599' }, failOnAppError: false },
          ],
          cache: 'off',
        },
      },
    );
    try {
      const statuses = outcome.results.map((result) => `${result.target.name} ${result.test.title} ${result.status}`).toSorted();
      expect(statuses).toEqual([
        'lenient throws and opts out passed',
        'lenient throws passed',
        'plain throws and opts out passed',
        'plain throws passed',
        'strict throws and opts out passed',
        'strict throws failed',
      ]);
    } finally {
      project.cleanup();
    }
  });

  it('refuses a run that asks it of an engine that reports no errors, before any test starts', async () => {
    const { outcome, project } = await runProject(
      { 'tests/errors.e2e.ts': TARGET_SUITE },
      {
        config: {
          targets: [{ name: 'quiet', engine: throwingEngine({ errors: false }), app: { url: 'http://127.0.0.1:4599' } }],
          failOnAppError: true,
          cache: 'off',
        },
      },
    );
    try {
      expect(outcome.status).toBe('error');
      expect(outcome.results.flatMap((result) => result.attempts)).toEqual([]);
      expect(outcome.report.run.errors.find((each) => each.code === 'UNSUPPORTED_CAPABILITY')?.message).toBe(
        'target "quiet" (engine throwing) reports no uncaught app errors, and failOnAppError is on for it in the config; set failOnAppError on the targets whose engine declares errors instead, or failOnAppError: false on this one',
      );
    } finally {
      project.cleanup();
    }
  });

  it('names the test that asks it of such an engine', async () => {
    const { outcome, project } = await runProject(
      { 'tests/errors.e2e.ts': `import { test } from 'e2e';\n\ntest('asks for it', { failOnAppError: true }, async () => {});\n\ntest('does not', async () => {});\n` },
      { config: { targets: [{ name: 'quiet', engine: throwingEngine({ errors: false }), app: { url: 'http://127.0.0.1:4599' } }], cache: 'off' } },
    );
    try {
      expect(outcome.report.run.errors.find((each) => each.code === 'UNSUPPORTED_CAPABILITY')?.message).toBe(
        'target "quiet" (engine throwing) reports no uncaught app errors, and test "asks for it" in tests/errors.e2e.ts turns failOnAppError on in its own or its group\'s options; turn it off there, or keep the test off this target with its targets or platforms option',
      );
    } finally {
      project.cleanup();
    }
  });

  it('counts every error the app threw before the attempt took its logs, and quotes the first', async () => {
    const { outcome, project } = await runProject(
      { 'tests/errors.e2e.ts': `import { test } from 'e2e';\n\ntest('starts on a storm', async ({ app }) => {\n  await app.open('/quiet');\n});\n` },
      { config: { targets: [{ name: 'storm', engine: throwingEngine({ atStart: 600 }), app: { url: 'http://127.0.0.1:4599' } }], failOnAppError: true, cache: 'off' } },
    );
    try {
      expect(resultByTitle(outcome, 'starts on a storm').attempts[0]?.error?.message).toBe(
        'the app threw 600 errors nothing caught, and failOnAppError is on: "TypeError: error 0"; "TypeError: error 1"; "TypeError: error 2"; and 597 more. Read them with app.errors, or set failOnAppError: false on a test that expects them',
      );
    } finally {
      project.cleanup();
    }
  });

  it('runs on such an engine when every test that runs turns it off', async () => {
    const { outcome, project } = await runProject(
      { 'tests/errors.e2e.ts': `import { test } from 'e2e';\n\ntest('opts out', { failOnAppError: false }, async () => {});\n` },
      { config: { targets: [{ name: 'quiet', engine: throwingEngine({ errors: false }), app: { url: 'http://127.0.0.1:4599' } }], failOnAppError: true, cache: 'off' } },
    );
    try {
      expect(resultByTitle(outcome, 'opts out').status).toBe('passed');
    } finally {
      project.cleanup();
    }
  });
});

/** One test a file, so a session names each by its file alone. */
const SESSION_TESTS = {
  'tests/throws.e2e.ts': `import { test } from 'e2e';\n\ntest('throws', async ({ app }) => {\n  await app.open('/boom');\n});\n`,
  'tests/quiet.e2e.ts': `import { test } from 'e2e';\n\ntest('stays quiet', async ({ app }) => {\n  await app.open('/quiet');\n});\n`,
  'tests/opts-out.e2e.ts': `import { test } from 'e2e';\n\ntest('opts out', { failOnAppError: false }, async ({ app }) => {\n  await app.open('/boom');\n});\n`,
  'tests/teardown.e2e.ts': `import { test } from 'e2e';\n\ntest.afterEach(async ({ app }) => {\n  await app.open('/boom-teardown');\n});\n\ntest('throws in afterEach', async ({ app }) => {\n  await app.open('/quiet');\n});\n`,
};

describe('failOnAppError in e2e mcp open_session {test}', { timeout: 120_000 }, () => {
  /** A session host on `engine` for the session suite, with failOnAppError on in its config. */
  function host(project: FixtureProject, engine: EngineHandle) {
    return new SessionHost({
      locateConfig: () => path.join(project.dir, 'e2e.config.ts'),
      loadConfig: async (configPath) => ({
        ...resolveConfig({ targets: [{ name: 'throwing', engine, app: { url: 'http://127.0.0.1:4599' } }], failOnAppError: true, cache: 'off' } as E2EConfig as never, { projectRoot: project.dir, env: {}, configPath }),
        configPath,
      }),
      loadEngineConfig: () => Promise.reject(new Error('these sessions open on the config')),
      env: {},
      headed: false,
      log: () => undefined,
    });
  }

  it('fails the test when its body ends, and reports what the app threw after it at close_session', async () => {
    const project = createProject(SESSION_TESTS);
    const sessions = host(project, throwingEngine());
    try {
      const thrown = await sessions.open({ test: 'tests/throws.e2e.ts' });
      expect(thrown).toMatch(/^Test "throws" \(tests\/throws\.e2e\.ts:\d+\) failed after \S+; \d+ steps? ran\.\nAPP_ERROR: the app threw an error nothing caught, and failOnAppError is on: "TypeError: failed \/boom"\./);
      await sessions.close('done');

      expect(await sessions.open({ test: 'tests/quiet.e2e.ts' })).toMatch(/^Test "stays quiet" .* passed/);
      expect(await sessions.close('done')).not.toContain('APP_ERROR');

      expect(await sessions.open({ test: 'tests/opts-out.e2e.ts' })).toMatch(/^Test "opts out" .* passed/);
      expect(await sessions.close('done')).not.toContain('APP_ERROR');

      expect(await sessions.open({ test: 'tests/teardown.e2e.ts' })).toMatch(/^Test "throws in afterEach" .* passed/);
      expect(await sessions.close('done')).toContain('Cleanup (afterEach): APP_ERROR: the app threw an error nothing caught, and failOnAppError is on: "TypeError: failed /boom-teardown".');
    } finally {
      await sessions.closeAll('done');
      project.cleanup();
    }
  });

  it('refuses a test that asks it of an engine that reports no errors, before anything boots', async () => {
    const project = createProject(SESSION_TESTS);
    const sessions = host(project, throwingEngine({ errors: false }));
    try {
      await expect(sessions.open({ test: 'tests/quiet.e2e.ts' })).rejects.toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
        message: 'target "throwing" (engine throwing) reports no uncaught app errors, and failOnAppError is on for it in the config; set failOnAppError on the targets whose engine declares errors instead, or failOnAppError: false on this one',
      });
      expect(await sessions.open({ test: 'tests/opts-out.e2e.ts' })).toMatch(/^Test "opts out" .* passed/);
      await sessions.close('done');
    } finally {
      project.cleanup();
    }
  });
});

const BROWSER_SUITE = `import { expect, test } from 'e2e';

const throwLater = () => {
  setTimeout(() => {
    throw new TypeError('thrown by the page');
  });
  return null;
};

test('passes on a page that throws nothing', async ({ app }) => {
  await app.open('/');
});

test('fails on an error the page threw', async ({ app, browser }) => {
  await app.open('/');
  await browser.evaluate(throwLater);
  await expect.poll(async () => (await app.errors.snapshot()).length).toBe(1);
});

test('fails on a rejection in a tab that closed', async ({ app, context }) => {
  await app.open('/');
  const second = await context.newScreen();
  await second.goto('/');
  await second.evaluate(() => {
    void Promise.reject(new RangeError('rejected in the second tab'));
    return null;
  });
  await expect.poll(async () => (await second.errors.snapshot()).length).toBe(1);
  await second.close();
});

test('fails on an error in a context it made', async ({ app, context }) => {
  await app.open('/');
  const other = await context.create({ name: 'other' });
  await other.app.open('/');
  await other.screen.evaluate(throwLater);
  await expect.poll(async () => (await other.app.errors.snapshot()).length).toBe(1);
});

test('opts out of an error it expects', { failOnAppError: false }, async ({ app, browser }) => {
  await app.open('/');
  await browser.evaluate(throwLater);
  await expect.poll(async () => (await app.errors.snapshot()).length).toBe(1);
});
`;

describe('failOnAppError in a browser', { timeout: 180_000 }, () => {
  let app: FixtureApp;
  let project: FixtureProject;
  let outcome: RunOutcome;

  beforeAll(async () => {
    app = await startFixtureApp();
    project = createProject({ 'tests/browser.e2e.ts': BROWSER_SUITE });
    outcome = await runExisting(project, { appUrl: app.url, config: { failOnAppError: true, cache: 'off' } });
  }, 180_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  const error = (title: string) => resultByTitle(outcome, title).attempts[0]?.error;

  it('fails a test on what the page, a closed tab, or a made context threw, and nothing else', () => {
    expect(outcome.results.map((result) => [result.test.title, result.status])).toEqual([
      ['passes on a page that throws nothing', 'passed'],
      ['fails on an error the page threw', 'failed'],
      ['fails on a rejection in a tab that closed', 'failed'],
      ['fails on an error in a context it made', 'failed'],
      ['opts out of an error it expects', 'passed'],
    ]);
    expect(error('fails on an error the page threw')).toMatchObject({ code: 'APP_ERROR', message: expect.stringContaining('thrown by the page') });
    expect(error('fails on a rejection in a tab that closed')).toMatchObject({ code: 'APP_ERROR', message: expect.stringContaining('rejected in the second tab') });
    expect(error('fails on an error in a context it made')).toMatchObject({ code: 'APP_ERROR', message: expect.stringContaining('thrown by the page') });
    assertValidReport(outcome.report);
  });
});
