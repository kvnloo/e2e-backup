/**
 * The app log files a run keeps: each attempt writes what `app.logs` and
 * `app.errors` kept as `logs/<context>.jsonl`, one per context, redacted
 * with what the attempt knows when it ends, and the report and the trace
 * page name them.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defineEngine, type EngineAttemptContext, type EngineHandle } from '@e2e-dev/core/lib/engine/index';
import { resultSegment } from '@e2e-dev/core/lib/run/artifacts';
import { secrets } from '@e2e-dev/core/lib/secrets';
import type { RunOutcome } from '../../src/run/runner.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { contentsUnder, createProject, resultByTitle, runExisting, runProject, webTarget, type FixtureProject } from '../helpers/run-project.ts';
import { snapshot } from '../helpers/snapshot.ts';

const LATE = 'late-value-4821';
const SPAN = 'oken: span-7730';
const SIBLING = 'sibling-value-9154';
const CODE = 'host-code-6604';
const CONTEXT_NAME = 'ctxname-2207';
const LONG = `${'x'.repeat(5_000)} end`;

// The values are spelled in parts, so the test file's own text never holds them.
const SUITE = `import { test } from 'e2e';
import { launch } from '@e2e-dev/core';
import { createFakeEngine, FAKE_APP } from '../../../helpers/fake-engine.ts';

const CODE = ['host', 'code', '6604'].join('-');
const CONTEXT_NAME = ['ctxname', '2207'].join('-');

test('logs whole', async ({ app }) => {
  await app.open('/whole');
});

test('logs nothing', async ({ app }) => {
  await app.open('/quiet');
});

test('learns a secret late', async ({ app }) => {
  await app.open('/late');
});

test.describe('members', { serial: true }, () => {
  test('first member', async ({ app }) => {
    await app.open('/one');
  });

  test('second member', async ({ app }) => {
    await app.open('/two');
  });
});

test('keeps each context apart', async ({ app, context }) => {
  await app.open('/own');
  const made = await context.create({ name: 'made' });
  await made.app.open('/sibling');
  await made.close();
  await app.open('/echo');
});

test('logs a value before a context learns it', async ({ app, context }) => {
  await app.open('/echo');
  const made = await context.create({ name: 'learner' });
  await made.app.open('/sibling');
});

test('names a context with a secret', async ({ context }) => {
  const made = await context.create({ name: CONTEXT_NAME });
  await made.app.open('/named');
});

test('keeps the file the engine wrote at its path', async ({ app }) => {
  await app.open('/engine-file');
});

test.describe('a host launched before the tests', () => {
  let host;

  test.beforeAll(async () => {
    const engine = createFakeEngine({
      logs: true,
      scene: () => [{ id: 'code', role: 'textbox', name: 'Code', value: '' }],
      onStartAttempt: (context) => context.appLog({ source: 'console', level: 'info', text: 'host session ready' }),
    }).engine;
    host = await launch(engine, { app: FAKE_APP, secrets: { CODE: () => CODE }, handleSignals: false });
  });

  test.afterAll(async () => {
    await host.close();
  });

  test('closes a session that learned a secret the test had logged', async ({ app }) => {
    await app.open('/code');
    const session = await host.newSession();
    await session.app.open('/');
    await session.screen.getByLabel('Code').fill(host.secret('CODE'));
    await session.close();
  });
});
`;

/** An engine that logs on each open as the path says, resolving secrets after the entries that hold them, and hosts a context on a sibling of its own. */
function loggingEngine(): EngineHandle {
  let current: EngineAttemptContext | undefined;
  return defineEngine({
    name: 'logging',
    version: '1.0.0',
    spiVersion: 1,
    platform: 'custom',
    logs: true,
    errors: true,
    secrets: [secrets.get('late'), secrets.get('span'), secrets.get('sibling')],
    observe: async () => snapshot([]),
    startAttempt: async (context) => {
      current = context;
    },
    endAttempt: async () => {
      current = undefined;
    },
    session: {
      open: async (url) => {
        const { pathname } = new URL(url);
        if (current === undefined || pathname === '/quiet') {
          return;
        }

        if (pathname === '/whole') {
          current.appLog({ source: 'console', level: 'debug', text: 'debug detail' });
          current.appLog({ source: 'console', level: 'info', text: LONG, location: { url: 'https://shop.test/app.js', line: 3, column: 7 } });
          current.appLog({ source: 'error', level: 'error', text: 'x', error: { name: 'RangeError', message: 'out of range', stack: 'RangeError: out of range\n    at f (app.js:1:1)' } });
          current.appLog({ source: 'console', level: 'warning', text: 'careful' });
          return;
        }

        if (pathname === '/late') {
          current.appLog({ source: 'console', level: 'info', text: `token ${LATE}`, location: { url: `https://shop.test/?t=${LATE}`, line: 2 } });
          current.appLog({ source: 'error', level: 'error', text: 'x', error: { name: 'Token', message: 'span-7730 failed', stack: 'Token: span-7730 failed\n    at g (app.js:2:2)' } });
          await current.resolveSecret(secrets.get('late'));
          await current.resolveSecret(secrets.get('span'));
          return;
        }

        if (pathname === '/sibling') {
          current.appLog({ source: 'console', level: 'info', text: `context has ${SIBLING}` });
          await current.resolveSecret(secrets.get('sibling'));
          return;
        }

        if (pathname === '/code') {
          current.appLog({ source: 'console', level: 'info', text: `code ${CODE}` });
          return;
        }

        if (pathname === '/engine-file') {
          mkdirSync(path.join(current.artifactsDir, 'logs'), { recursive: true });
          writeFileSync(path.join(current.artifactsDir, 'logs/default.jsonl'), 'the engine\'s own\n');
          current.appLog({ source: 'console', level: 'info', text: 'beside the engine\'s file' });
          return;
        }

        if (pathname === '/block') {
          writeFileSync(path.join(current.artifactsDir, 'logs'), 'a file where the directory goes');
          current.appLog({ source: 'console', level: 'info', text: 'cannot be written' });
          return;
        }

        if (pathname === '/echo') {
          current.appLog({ source: 'console', level: 'warning', text: `echo ${SIBLING}` });
          return;
        }

        current.appLog({ source: 'console', level: 'warning', text: `opened ${pathname}` });
      },
    },
    sibling: () => loggingEngine(),
  });
}

/** The lines of the JSON Lines file at `reportPath`, parsed. */
function readLines(project: FixtureProject, reportPath: string | undefined): unknown[] {
  return readFileSync(path.join(project.dir, '.e2e/results', reportPath ?? ''), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line): unknown => JSON.parse(line));
}

describe('app log files', { timeout: 120_000 }, () => {
  let project: FixtureProject;
  let outcome: RunOutcome;

  /** The directory of the test titled `title` under the run's results, where its trace page and attempts are. */
  const resultDir = (title: string): string => {
    const result = outcome.report.run.results.find((candidate) => candidate.titlePath.at(-1) === title);
    return path.join(project.dir, '.e2e/results', result === undefined ? '' : resultSegment(result));
  };

  beforeAll(async () => {
    project = createProject({ 'tests/logs.e2e.ts': SUITE });
    outcome = await runExisting(project, {
      config: {
        targets: [{ name: 'logging', engine: loggingEngine(), app: { url: 'http://127.0.0.1:4599' } }],
        cache: 'off',
        trace: 'on',
        secrets: { late: () => LATE, span: () => SPAN, sibling: () => SIBLING, ctxname: CONTEXT_NAME },
      },
    });
  }, 120_000);

  afterAll(() => project?.cleanup());

  it('writes every entry whole, by index, and names the file in the report and on the trace page', () => {
    const result = resultByTitle(outcome, 'logs whole');
    expect(result.status).toBe('passed');
    const [file, ...others] = result.attempts[0]!.artifacts.filter((artifact) => artifact.kind === 'log');
    expect(others).toEqual([]);
    expect(file).toMatchObject({ kind: 'log', mediaType: 'application/x-ndjson', redaction: 'complete', producer: { kind: 'attempt' } });
    expect(file?.actor).toBeUndefined();
    expect(file?.path).toMatch(/\/attempt-1\/logs\/default\.jsonl$/);
    expect(file?.size).toBeGreaterThan(LONG.length);
    expect(file?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(readLines(project, file?.path)).toEqual([
      { kind: 'log', index: 1, at: expect.any(String), level: 'debug', text: 'debug detail' },
      { kind: 'log', index: 2, at: expect.any(String), level: 'info', text: LONG, location: { url: 'https://shop.test/app.js', line: 3, column: 7 } },
      { kind: 'error', index: 3, at: expect.any(String), name: 'RangeError', message: 'out of range', stack: 'RangeError: out of range\n    at f (app.js:1:1)' },
      { kind: 'log', index: 4, at: expect.any(String), level: 'warning', text: 'careful' },
    ]);
    const page = readFileSync(path.join(resultDir(result.test.title), 'trace.md'), 'utf8');
    expect(page).toContain('## App log');
    expect(page).toContain(`[app log](attempt-1/logs/default.jsonl)`);
    assertValidReport(outcome.report);
  });

  it('writes no file for an attempt that kept no entry', () => {
    const result = resultByTitle(outcome, 'logs nothing');
    expect(result.status).toBe('passed');
    expect(result.attempts[0]!.artifacts.filter((artifact) => artifact.kind === 'log')).toEqual([]);
    expect(existsSync(path.join(resultDir(result.test.title), 'attempt-1/logs'))).toBe(false);
  });

  it('redacts a secret the attempt learned after the entry arrived, and one that spans an error\'s name and message', () => {
    const result = resultByTitle(outcome, 'learns a secret late');
    expect(result.status).toBe('passed');
    const file = result.attempts[0]!.artifacts.find((artifact) => artifact.kind === 'log');
    expect(readLines(project, file?.path)).toEqual([
      { kind: 'log', index: 1, at: expect.any(String), level: 'info', text: 'token <secret:late>', location: { url: 'https://shop.test/?t=<secret:late>', line: 2 } },
      { kind: 'error', index: 2, at: expect.any(String), name: '', message: 'T<secret:span> failed', stack: 'T<secret:span> failed\n    at g (app.js:2:2)' },
    ]);
  });

  it('writes a file per context, the context\'s under its name, with a closed context\'s secret redacted in both', () => {
    const result = resultByTitle(outcome, 'keeps each context apart');
    expect(result.status).toBe('passed');
    const files = result.attempts[0]!.artifacts.filter((artifact) => artifact.kind === 'log');
    expect(files.map((artifact) => [artifact.actor, artifact.path?.split('/').slice(-2).join('/')])).toEqual([
      ['made', 'logs/made.jsonl'],
      [undefined, 'logs/default.jsonl'],
    ]);
    expect(readLines(project, files[0]?.path)).toEqual([{ kind: 'log', index: 1, at: expect.any(String), level: 'info', text: 'context has <secret:sibling>' }]);
    expect(readLines(project, files[1]?.path)).toEqual([
      { kind: 'log', index: 1, at: expect.any(String), level: 'warning', text: 'opened /own' },
      { kind: 'log', index: 2, at: expect.any(String), level: 'warning', text: 'echo <secret:sibling>' },
    ]);
    const page = readFileSync(path.join(resultDir(result.test.title), 'trace.md'), 'utf8');
    expect(page).toContain('[made app log](attempt-1/logs/made.jsonl)');
    expect(page).toContain('[app log](attempt-1/logs/default.jsonl)');
  });

  it('writes each serial group member a file of its own, and links each member\'s page to its own', () => {
    const [group] = outcome.report.run.serialGroups;
    const attempt = group!.attempts[0]!;
    const files = attempt.artifacts.filter((artifact) => artifact.kind === 'log');
    // Each member's own steps and file are minted from its own attempt id, the file's name prefix.
    const minted = attempt.members.map((member) => member.steps[0]!.id.split(':')[0]);
    expect(files.map((artifact) => artifact.path?.split('/').slice(-2).join('/'))).toEqual(minted.map((id) => `logs/${id}-default.jsonl`));
    expect(files.map((artifact) => readLines(project, artifact.path))).toEqual([
      [{ kind: 'log', index: 1, at: expect.any(String), level: 'warning', text: 'opened /one' }],
      [{ kind: 'log', index: 1, at: expect.any(String), level: 'warning', text: 'opened /two' }],
    ]);
    for (const [index, title] of ['first member', 'second member'].entries()) {
      const page = readFileSync(path.join(resultDir(title), 'trace.md'), 'utf8');
      expect(page).toContain(`logs/${minted[index]}-default.jsonl`);
      expect(page).not.toContain(`logs/${minted[1 - index]}-default.jsonl`);
    }
  });

  it('redacts a value the test logged before a context learned it, in the file, the trace page, and the report', () => {
    const result = resultByTitle(outcome, 'logs a value before a context learns it');
    expect(result.status).toBe('passed');
    const attempt = result.attempts[0]!;
    const own = attempt.artifacts.find((artifact) => artifact.kind === 'log' && artifact.actor === undefined);
    expect(readLines(project, own?.path)).toEqual([{ kind: 'log', index: 1, at: expect.any(String), level: 'warning', text: 'echo <secret:sibling>' }]);
    expect(attempt.appLog?.map((record) => record.text)).toEqual(['echo <secret:sibling>']);
    expect(readFileSync(path.join(resultDir(result.test.title), 'trace.md'), 'utf8')).toContain('echo <secret:sibling>');
  });

  it('keeps a context name that holds a secret out of its file\'s path and redacts it as the artifact\'s actor', () => {
    const result = resultByTitle(outcome, 'names a context with a secret');
    expect(result.status).toBe('passed');
    const files = result.attempts[0]!.artifacts.filter((artifact) => artifact.kind === 'log');
    expect(files.map((artifact) => [artifact.actor, artifact.path?.split('/').slice(-2).join('/')])).toEqual([['<secret:ctxname>', 'logs/context-1.jsonl']]);
    expect(readLines(project, files[0]?.path)).toEqual([{ kind: 'log', index: 1, at: expect.any(String), level: 'warning', text: 'opened /named' }]);
  });

  it('writes beside a file the engine left at the path, keeping it', () => {
    const result = resultByTitle(outcome, 'keeps the file the engine wrote at its path');
    expect(result.status).toBe('passed');
    const file = result.attempts[0]!.artifacts.find((artifact) => artifact.kind === 'log');
    expect(file?.path).toMatch(/\/attempt-1\/logs\/default~2\.jsonl$/);
    expect(readLines(project, file?.path)).toEqual([{ kind: 'log', index: 1, at: expect.any(String), level: 'info', text: 'beside the engine\'s file' }]);
    expect(readFileSync(path.join(resultDir(result.test.title), 'attempt-1/logs/default.jsonl'), 'utf8')).toBe('the engine\'s own\n');
  });

  it('keeps what a session of a host launched before the test learned redacted after it closes, and writes the session\'s own file', () => {
    const result = resultByTitle(outcome, 'closes a session that learned a secret the test had logged');
    expect(result.status, JSON.stringify(result.attempts[0]?.error)).toBe('passed');
    const files = result.attempts[0]!.artifacts.filter((artifact) => artifact.kind === 'log');
    expect(files.map((artifact) => [artifact.actor, artifact.path?.split('/').slice(-2).join('/')])).toEqual([
      ['launch-1', 'logs/launch-1.jsonl'],
      [undefined, 'logs/default.jsonl'],
    ]);
    expect(readLines(project, files[0]?.path)).toEqual([{ kind: 'log', index: 1, at: expect.any(String), level: 'info', text: 'host session ready' }]);
    expect(readLines(project, files[1]?.path)).toEqual([{ kind: 'log', index: 1, at: expect.any(String), level: 'info', text: 'code <secret:CODE>' }]);
  });

  it('leaves no secret value in any file the run wrote, nor in the report', () => {
    for (const [file, text] of contentsUnder(path.join(project.dir, '.e2e'))) {
      for (const value of [LATE, SPAN, SIBLING, CODE]) expect(text, file).not.toContain(value);
    }
    for (const value of [LATE, SPAN, SIBLING, CODE]) expect(JSON.stringify(outcome.report)).not.toContain(value);
    // The context's name reaches no log file, in its path or its contents.
    for (const [file, text] of contentsUnder(path.join(project.dir, '.e2e'))) {
      if (file.endsWith('.jsonl')) expect(`${file}\n${text}`, file).not.toContain(CONTEXT_NAME);
    }
  });
});

describe('app log files that cannot be written', { timeout: 120_000 }, () => {
  const engineConfig = {
    targets: [{ name: 'logging', engine: loggingEngine(), app: { url: 'http://127.0.0.1:4599' } }],
    cache: 'off' as const,
    secrets: { late: () => LATE, span: () => SPAN, sibling: () => SIBLING },
  };

  it('fails the attempt\'s cleanup and the run, though the test passed', async () => {
    const { outcome, project } = await runProject(
      { 'tests/blocked.e2e.ts': `import { test } from 'e2e';\n\ntest('blocked', async ({ app }) => {\n  await app.open('/block');\n});\n` },
      { config: engineConfig },
    );
    try {
      const attempt = resultByTitle(outcome, 'blocked').attempts[0]!;
      expect(attempt.status).toBe('passed');
      expect(attempt.cleanup).toBe('failed');
      expect(attempt.secondaryErrors).toEqual([expect.objectContaining({ phase: 'cleanup' })]);
      expect(attempt.artifacts.filter((artifact) => artifact.kind === 'log')).toEqual([]);
      expect(outcome.exitCode).not.toBe(0);
      assertValidReport(outcome.report);
    } finally {
      project.cleanup();
    }
  });

  it('fails a serial group\'s cleanup and the run when a member\'s file cannot be written', async () => {
    const { outcome, project } = await runProject(
      {
        'tests/blocked.e2e.ts': `import { test } from 'e2e';

test.describe('members', { serial: true }, () => {
  test('first member', async ({ app }) => {
    await app.open('/block');
  });

  test('second member', async ({ app }) => {
    await app.open('/two');
  });
});
`,
      },
      { config: engineConfig },
    );
    try {
      const attempt = outcome.report.run.serialGroups[0]!.attempts[0]!;
      expect(attempt.status).toBe('passed');
      expect(attempt.cleanup).toBe('failed');
      expect(attempt.secondaryErrors.filter((error) => error.phase === 'cleanup')).toHaveLength(2);
      expect(attempt.members.flatMap((member) => member.secondaryErrors)).toEqual([]);
      expect(outcome.exitCode).not.toBe(0);
      assertValidReport(outcome.report);
    } finally {
      project.cleanup();
    }
  });
});

const PAGE = `<!doctype html>
<title>Logs</title>
<h1>Logs</h1>
<script>
  console.info('page ready ' + 'y'.repeat(2000));
  console.warn('careful');
  setTimeout(() => { throw new TypeError('boom from the page'); }, 0);
</script>
`;

describe('app log files in a browser', { timeout: 120_000 }, () => {
  let server: Server;
  let url: string;

  beforeAll(async () => {
    server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('writes what the page logged and threw, whole, as the attempt\'s app log file', async () => {
    const { outcome, project } = await runProject(
      {
        'tests/browser.e2e.ts': `import { expect, test } from 'e2e';

test('logs in a browser', async ({ app }) => {
  await app.open('/');
  await expect.poll(async () => (await app.errors.snapshot()).length).toBe(1);
});
`,
      },
      { config: { targets: [webTarget('web', url)], cache: 'off' } },
    );
    try {
      const result = resultByTitle(outcome, 'logs in a browser');
      expect(result.status, JSON.stringify(result.attempts[0]?.error)).toBe('passed');
      const file = result.attempts[0]!.artifacts.find((artifact) => artifact.kind === 'log');
      expect(file?.path).toMatch(/\/attempt-1\/logs\/default\.jsonl$/);
      const lines = readLines(project, file?.path);
      expect(lines).toEqual([
        expect.objectContaining({ kind: 'log', index: 1, level: 'info', text: `page ready ${'y'.repeat(2000)}` }),
        expect.objectContaining({ kind: 'log', index: 2, level: 'warning', text: 'careful' }),
        expect.objectContaining({ kind: 'error', index: 3, name: 'TypeError', message: 'boom from the page' }),
      ]);
      assertValidReport(outcome.report);
    } finally {
      project.cleanup();
    }
  });
});
