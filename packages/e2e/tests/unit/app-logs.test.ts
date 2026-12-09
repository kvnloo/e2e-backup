/**
 * `app.logs` and `app.errors`, and a window screen's: the console entries
 * and uncaught errors an engine reports, kept whole for the attempt apart
 * from the trace's app log, read redacted, and refused on an engine that
 * does not declare them.
 */

import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { connectEngine, defineEngine, describeEngine, loopbackTransport, type AppLogEntry, type Engine, type EngineInitInfo } from '@e2e-dev/core/lib/engine/index';
import { createEngineSession } from '@e2e-dev/core/lib/engine/session';
import type { AppEvent } from '@e2e-dev/core/lib/engine/surface';
import { uncaughtAppErrorFailure } from '@e2e-dev/core/lib/run/log-stream';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { StepRecorder } from '@e2e-dev/core/lib/run/steps';
import type { AppError, LogEntry, WindowContext } from '@e2e-dev/core/lib/types';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { createFakeEngine, type FakeEngineBehavior } from '../helpers/fake-engine.ts';

const AT = '2026-01-01T00:00:00.000Z';

const log = (entry: AppLogEntry): AppEvent => ({ kind: 'log', entry });

const initInfo = (): EngineInitInfo => ({
  runId: 'run',
  targetName: 'toy',
  projectRoot: process.cwd(),
  app: {},
  env: process.env,
  headed: false,
  workerSlot: 0,
  signal: new AbortController().signal,
  log: () => {},
});

/** An attempt on a fake engine that declares `logs` and `errors` unless told otherwise, with what a test reads back. */
function attempt(behavior: FakeEngineBehavior = {}, options: { readonly redact?: (text: string) => string } = {}) {
  const fake = createFakeEngine({ logs: true, errors: true, ...behavior });
  const { fixtures, steps } = attemptFixtures(fake.engine, options);
  return {
    fake,
    steps,
    app: fixtures.app,
    fixtures,
    report: (entry: AppLogEntry, at = AT) => steps.recordAppEvent(log(entry), at),
  };
}

/** What `act` threw or rejected with: some refusals are thrown before a promise exists. */
async function failure(act: () => unknown): Promise<unknown> {
  try {
    await act();
    return undefined;
  } catch (error) {
    return error;
  }
}

const texts = (entries: readonly LogEntry[]): string[] => entries.map((entry) => entry.text);
const messages = (errors: readonly AppError[]): string[] => errors.map((error) => error.message);

describe('app.logs and app.errors', () => {
  it('return the console entries and errors whole, in one index sequence, leaving network and system lines to the trace', async () => {
    const { app, report } = attempt();
    const long = `${'x'.repeat(400)} end`;
    report({ source: 'console', level: 'info', text: long, location: { url: 'https://shop.test/app.js', line: 3, column: 7 } });
    report({ source: 'network', level: 'error', text: 'GET /api 500' });
    report({ source: 'error', level: 'error', text: 'TypeError: x is undefined', error: { name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x is undefined\n    at f (app.js:1:1)' } });
    report({ source: 'system', level: 'warning', text: 'low memory' });
    report({ source: 'error', level: 'error', text: 'Uncaught boom' });
    report({ source: 'console', level: 'warning', text: 'careful' });

    expect(await app.logs.snapshot()).toEqual([
      { index: 1, at: AT, level: 'info', text: long, location: { url: 'https://shop.test/app.js', line: 3, column: 7 } },
      { index: 4, at: AT, level: 'warning', text: 'careful' },
    ]);
    expect(await app.errors.snapshot()).toEqual([
      { index: 2, at: AT, name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x is undefined\n    at f (app.js:1:1)' },
      { index: 3, at: AT, name: '', message: 'Uncaught boom', stack: '' },
    ]);
  });

  it('returns a new array each time and records each read as a resource step', async () => {
    const { app, report, steps } = attempt();
    report({ source: 'console', level: 'info', text: 'one' });
    const first = await app.logs.snapshot();
    report({ source: 'console', level: 'info', text: 'two' });
    expect(texts(first)).toEqual(['one']);
    expect(texts(await app.logs.snapshot())).toEqual(['one', 'two']);
    await app.errors.snapshot();
    expect(steps.all().map((step) => [step.kind, step.api, step.label, step.status])).toEqual([
      ['resource', 'app.logs.snapshot', '', 'passed'],
      ['resource', 'app.logs.snapshot', '', 'passed'],
      ['resource', 'app.errors.snapshot', '', 'passed'],
    ]);
  });

  it('reads nothing kept before the app opens, never failing for it', async () => {
    const { app } = attempt();
    expect(await app.logs.snapshot()).toEqual([]);
    expect(await app.errors.snapshot()).toEqual([]);
    expect(texts(await app.logs.watch().snapshot())).toEqual([]);
    expect(() => app.logs.subscribe(() => undefined)()).not.toThrow();
  });

  it('keeps debug entries out of the trace, and traceOnly entries out of app.logs and app.errors', async () => {
    const { app, report, steps } = attempt();
    report({ source: 'console', level: 'debug', text: 'tick' });
    report({ source: 'console', level: 'warning', text: '[engine] dialog dismissed', traceOnly: true });
    report({ source: 'error', level: 'error', text: 'engine notice', traceOnly: true });
    report({ source: 'console', level: 'info', text: 'ready' });
    expect((await app.logs.snapshot()).map(({ index, level, text }) => ({ index, level, text }))).toEqual([
      { index: 1, level: 'debug', text: 'tick' },
      { index: 2, level: 'info', text: 'ready' },
    ]);
    expect(await app.errors.snapshot()).toEqual([]);
    expect(steps.appLog().map(({ source, level, text }) => ({ source, level, text }))).toEqual([
      { source: 'console', level: 'warning', text: '[engine] dialog dismissed' },
      { source: 'error', level: 'error', text: 'engine notice' },
      { source: 'console', level: 'info', text: 'ready' },
    ]);
  });

  it('keeps 500 entries in each of its three buffers, dropping the oldest, so chatter never pushes out an error', async () => {
    const { app, report } = attempt();
    report({ source: 'error', level: 'error', text: 'first error' });
    report({ source: 'console', level: 'error', text: 'first console error' });
    for (let index = 0; index < 600; index += 1) report({ source: 'console', level: index % 2 === 0 ? 'info' : 'debug', text: `chatter ${index}` });
    for (let index = 0; index < 499; index += 1) report({ source: 'console', level: 'warning', text: `warning ${index}` });
    for (let index = 0; index < 499; index += 1) report({ source: 'error', level: 'error', text: `error ${index}` });

    const logs = await app.logs.snapshot();
    const errors = await app.errors.snapshot();
    expect(logs.filter((entry) => entry.level === 'info' || entry.level === 'debug').map((entry) => entry.text)).toEqual(
      Array.from({ length: 500 }, (_, index) => `chatter ${index + 100}`),
    );
    expect(logs.filter((entry) => entry.level === 'error' || entry.level === 'warning')).toHaveLength(500);
    expect(logs.find((entry) => entry.level === 'error')?.text).toBe('first console error');
    expect(messages(errors)).toHaveLength(500);
    expect(errors[0]?.message).toBe('first error');
    // One sequence, oldest first: the gap is the chatter dropped for its cap.
    expect(logs.map((entry) => entry.index)).toEqual(logs.map((entry) => entry.index).toSorted((a, b) => a - b));
    expect(logs.find((entry) => entry.text === 'chatter 100')?.index).toBe(103);

    report({ source: 'console', level: 'error', text: 'one more' });
    const after = (await app.logs.snapshot()).filter((entry) => entry.level === 'error' || entry.level === 'warning');
    expect(after).toHaveLength(500);
    expect(after[0]?.text).toBe('warning 0');
    expect(after.at(-1)?.text).toBe('one more');
  });

  it('refuses unexpected arguments', async () => {
    const { app } = attempt();
    const snapshot = app.logs.snapshot as (...args: unknown[]) => Promise<unknown>;
    expect(await failure(() => snapshot({ level: 'error' }))).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'app.logs.snapshot() takes no arguments' });
    expect(await failure(() => app.errors.subscribe('listener' as never))).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'app.errors.subscribe() takes the function to call with each entry' });
    expect(await failure(() => app.logs.subscribe(() => undefined, { once: true } as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(() => app.logs.subscribe(() => undefined, 'signal' as never))).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'app.logs.subscribe options must be a plain object' });
    const watch = app.errors.watch as (...args: unknown[]) => unknown;
    expect(await failure(() => watch('extra'))).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'app.errors.watch() takes no arguments' });
  });

  it('refuses a signal that is no AbortSignal before replaying anything', async () => {
    const { app, report } = attempt();
    report({ source: 'console', level: 'info', text: 'held' });
    const seen: string[] = [];
    expect(await failure(() => app.logs.subscribe((entry) => seen.push(entry.text), { signal: 'x' as never }))).toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'app.logs.subscribe() options.signal must be an AbortSignal',
    });
    expect(seen).toEqual([]);
  });
});

describe('an engine that does not declare logs or errors', () => {
  it('refuses every read of what it did not declare with UNSUPPORTED_CAPABILITY, and records the failed snapshot', async () => {
    const { app, steps } = attempt({ logs: false, errors: false });
    for (const read of [() => app.logs.snapshot(), () => app.logs.watch(), () => app.logs.subscribe(() => undefined)]) {
      expect(await failure(read)).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: 'app.logs needs an engine that declares logs, and the engine of this target does not' });
    }
    for (const read of [() => app.errors.snapshot(), () => app.errors.watch(), () => app.errors.subscribe(() => undefined)]) {
      expect(await failure(read)).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: 'app.errors needs an engine that declares errors, and the engine of this target does not' });
    }
    expect(steps.all().map((step) => [step.api, step.status])).toEqual([
      ['app.logs.snapshot', 'failed'],
      ['app.errors.snapshot', 'failed'],
    ]);
  });

  it('reads the one it declared', async () => {
    const { app, report } = attempt({ logs: true, errors: false });
    report({ source: 'console', level: 'info', text: 'ready' });
    expect(texts(await app.logs.snapshot())).toEqual(['ready']);
    expect(await failure(() => app.errors.snapshot())).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('refuses it on a window screen too', async () => {
    const { fixtures } = attempt({ screens: {}, logs: false, errors: false });
    const screen = (fixtures.context as WindowContext).screen;
    expect(await failure(() => screen.logs.snapshot())).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: 'screen.logs needs an engine that declares logs, and the engine of this target does not' });
    expect(await failure(() => screen.errors.watch())).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: 'screen.errors needs an engine that declares errors, and the engine of this target does not' });
  });
});

describe('watch', () => {
  it('holds only what arrives after it, apart from the view it came from and from other watches', async () => {
    const { app, report } = attempt();
    report({ source: 'console', level: 'info', text: 'before' });
    const watched = app.logs.watch();
    expect(await watched.snapshot()).toEqual([]);
    report({ source: 'console', level: 'info', text: 'middle' });
    const later = watched.watch();
    report({ source: 'console', level: 'info', text: 'after' });
    // An error takes an index too, so a log watch set after it starts past it.
    report({ source: 'error', level: 'error', text: 'boom' });
    expect(texts(await app.logs.snapshot())).toEqual(['before', 'middle', 'after']);
    expect(texts(await watched.snapshot())).toEqual(['middle', 'after']);
    expect(texts(await later.snapshot())).toEqual(['after']);
    expect(messages(await app.errors.watch().snapshot())).toEqual([]);
  });

  it('holds what arrives after it on its own kind only', async () => {
    const { app, report } = attempt();
    const errors = app.errors.watch();
    report({ source: 'console', level: 'error', text: 'console error' });
    report({ source: 'error', level: 'error', text: 'uncaught' });
    expect(messages(await errors.snapshot())).toEqual(['uncaught']);
  });
});

describe('subscribe', () => {
  it('replays what the view holds, then hands over each new entry, until unsubscribed', () => {
    const { app, report } = attempt();
    report({ source: 'console', level: 'info', text: 'one' });
    report({ source: 'console', level: 'info', text: 'two' });
    const seen: string[] = [];
    const unsubscribe = app.logs.subscribe((entry) => seen.push(entry.text));
    expect(seen).toEqual(['one', 'two']);
    report({ source: 'console', level: 'info', text: 'three' });
    report({ source: 'error', level: 'error', text: 'not a log' });
    expect(seen).toEqual(['one', 'two', 'three']);
    unsubscribe();
    unsubscribe();
    report({ source: 'console', level: 'info', text: 'four' });
    expect(seen).toEqual(['one', 'two', 'three']);
  });

  it('replays only what a watch holds', () => {
    const { app, report } = attempt();
    report({ source: 'error', level: 'error', text: 'old' });
    const watched = app.errors.watch();
    report({ source: 'error', level: 'error', text: 'new' });
    const seen: AppError[] = [];
    watched.subscribe((error) => seen.push(error));
    report({ source: 'error', level: 'error', text: 'newer' });
    expect(messages(seen)).toEqual(['new', 'newer']);
  });

  it('stops when its signal aborts, and never calls the listener for a signal aborted already', () => {
    const { app, report } = attempt();
    report({ source: 'console', level: 'info', text: 'held' });
    const aborted = new AbortController();
    aborted.abort();
    const never: string[] = [];
    const unsubscribe = app.logs.subscribe((entry) => never.push(entry.text), { signal: aborted.signal });
    expect(() => unsubscribe()).not.toThrow();

    const controller = new AbortController();
    const seen: string[] = [];
    app.logs.subscribe((entry) => seen.push(entry.text), { signal: controller.signal });
    report({ source: 'console', level: 'info', text: 'live' });
    controller.abort();
    report({ source: 'console', level: 'info', text: 'too late' });
    expect(never).toEqual([]);
    expect(seen).toEqual(['held', 'live']);
  });

  it('stops replaying when the listener aborts its own signal', () => {
    const { app, report } = attempt();
    report({ source: 'console', level: 'info', text: 'one' });
    report({ source: 'console', level: 'info', text: 'two' });
    const controller = new AbortController();
    const seen: string[] = [];
    app.logs.subscribe((entry) => {
      seen.push(entry.text);
      controller.abort();
    }, { signal: controller.signal });
    report({ source: 'console', level: 'info', text: 'three' });
    expect(seen).toEqual(['one']);
  });

  it('keeps delivering past a listener that throws, to it and to the others', () => {
    const { app, report } = attempt();
    const seen: string[] = [];
    app.logs.subscribe((entry) => {
      seen.push(`throwing ${entry.text}`);
      throw new Error('listener bug');
    });
    app.logs.subscribe((entry) => seen.push(entry.text));
    expect(() => report({ source: 'console', level: 'info', text: 'one' })).not.toThrow();
    report({ source: 'console', level: 'info', text: 'two' });
    expect(seen).toEqual(['throwing one', 'one', 'throwing two', 'two']);
  });

  it('delivers an entry once to a listener that another listener subscribes while that entry is delivered', () => {
    const { app, report } = attempt();
    const seen: string[] = [];
    let subscribed = false;
    app.logs.subscribe(() => {
      if (subscribed) {
        return;
      }

      subscribed = true;
      app.logs.subscribe((entry) => seen.push(entry.text));
    });
    report({ source: 'console', level: 'info', text: 'one' });
    report({ source: 'console', level: 'info', text: 'two' });
    expect(seen).toEqual(['one', 'two']);
  });

  it('keeps a listener\'s rejected promise from reaching the process as an unhandled rejection', async () => {
    const { app, report } = attempt();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const seen: string[] = [];
      app.logs.subscribe(async (entry) => {
        seen.push(entry.text);
        throw new Error('async listener bug');
      });
      report({ source: 'console', level: 'info', text: 'one' });
      report({ source: 'console', level: 'info', text: 'two' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(seen).toEqual(['one', 'two']);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('ends with the attempt, which keeps what it held readable', async () => {
    const { app, report, steps } = attempt();
    const seen: string[] = [];
    app.logs.subscribe((entry) => seen.push(entry.text));
    report({ source: 'console', level: 'info', text: 'during' });
    steps.appLogs.close();
    report({ source: 'console', level: 'info', text: 'after the end' });
    expect(seen).toEqual(['during']);
    expect(texts(await app.logs.snapshot())).toEqual(['during']);
    const late: string[] = [];
    app.logs.subscribe((entry) => late.push(entry.text))();
    expect(late).toEqual(['during']);
  });
});

describe('redaction', () => {
  it('redacts every text field when it is read or delivered, with what the attempt knows by then', async () => {
    const known = new Set<string>();
    const redact = (text: string): string => [...known].reduce((each, secret) => each.replaceAll(secret, '[secret]'), text);
    const { app, report } = attempt({}, { redact });
    report({ source: 'console', level: 'info', text: 'token hunter2', location: { url: 'https://shop.test/?t=hunter2', line: 1 } });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'hunter2Error', message: 'bad hunter2', stack: 'at hunter2 (app.js)' } });
    const delivered: LogEntry[] = [];
    app.logs.subscribe((entry) => delivered.push(entry));
    expect(delivered[0]?.text).toBe('token hunter2');

    // Learned mid-attempt, after the entries arrived.
    known.add('hunter2');
    expect(await app.logs.snapshot()).toEqual([
      { index: 1, at: AT, level: 'info', text: 'token [secret]', location: { url: 'https://shop.test/?t=[secret]', line: 1 } },
    ]);
    expect(await app.errors.snapshot()).toEqual([{ index: 2, at: AT, name: '[secret]Error', message: 'bad [secret]', stack: 'at [secret] (app.js)' }]);
    report({ source: 'console', level: 'info', text: 'again hunter2' });
    expect(delivered.at(-1)?.text).toBe('again [secret]');
    const replayed: LogEntry[] = [];
    app.logs.subscribe((entry) => replayed.push(entry));
    expect(texts(replayed)).toEqual(['token [secret]', 'again [secret]']);
  });

  it('keeps a secret redacted after the session beside the attempt that shared it closes', async () => {
    const known = new Set(['sibling-secret']);
    const redact = (text: string): string => [...known].reduce((each, secret) => each.replaceAll(secret, '[secret]'), text);
    const { app, report, steps } = attempt({}, { redact });
    report({ source: 'console', level: 'warning', text: 'saw sibling-secret', location: { url: 'https://shop.test/?k=sibling-secret' } });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'Error', message: 'sibling-secret leaked', stack: 'Error: sibling-secret leaked' } });

    // The sibling session closed and took its secret back.
    known.delete('sibling-secret');
    expect(await app.logs.snapshot()).toMatchObject([{ text: 'saw [secret]', location: { url: 'https://shop.test/?k=[secret]' } }]);
    expect(await app.errors.snapshot()).toMatchObject([{ name: 'Error', message: '[secret] leaked', stack: 'Error: [secret] leaked' }]);
    const replayed: string[] = [];
    app.logs.subscribe((entry) => replayed.push(entry.text));
    app.errors.subscribe((error) => replayed.push(error.message));
    expect(replayed).toEqual(['saw [secret]', '[secret] leaked']);
    expect(steps.appLog().map((record) => record.text)).toEqual(['saw [secret] (at https://shop.test/?k=[secret])', 'x']);
  });

  it('redacts a secret learned mid-attempt in the trace\'s app log, before cutting it', async () => {
    const known = new Set<string>();
    const redact = (text: string): string => [...known].reduce((each, secret) => each.replaceAll(secret, '[secret]'), text);
    const { app, report, steps } = attempt({}, { redact });
    report({ source: 'console', level: 'error', text: `${'x'.repeat(295)}hunter2 and more` });
    report({ source: 'network', level: 'warning', text: 'GET /?t=hunter2 401' });

    known.add('hunter2');
    expect(steps.appLog().map((record) => record.text)).toEqual([`${'x'.repeat(295)}[sec…`, 'GET /?t=[secret] 401']);
    expect(texts(await app.logs.snapshot())).toEqual([`${'x'.repeat(295)}[secret] and more`]);
  });

  it('keeps a secret that spans an error\'s name and message redacted, whether known when it arrived or learned later', async () => {
    const known = new Set(['Error: hunt']);
    const redact = (text: string): string => [...known].reduce((each, secret) => each.replaceAll(secret, '[secret]'), text);
    const { app, report } = attempt({}, { redact });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'Error', message: 'hunter2 failed', stack: 'Error: hunter2 failed' } });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'Token', message: 'abc: def', stack: '' } });

    // Learned after the second error arrived: it spans the name, the `: `, and the message.
    known.add('Token: abc');
    expect(await app.errors.snapshot()).toMatchObject([
      { name: '', message: '[secret]er2 failed', stack: '[secret]er2 failed' },
      { name: '', message: '[secret]: def', stack: '' },
    ]);
    const delivered: AppError[] = [];
    app.errors.subscribe((error) => delivered.push(error));
    for (const { name, message } of delivered) {
      expect(`${name}: ${message}`).not.toContain('Error: hunt');
      expect(`${name}: ${message}`).not.toContain('Token: abc');
    }
  });

  it('redacts a provider key a test sets after an entry arrived, in what subscribe replays', () => {
    const key = `sk-late-${'k'.repeat(24)}`;
    const { app, report } = attempt({}, { redact: (text) => processSecrets.redact(text) });
    report({ source: 'console', level: 'info', text: `using ${key}` });
    process.env.ANTHROPIC_API_KEY = key;
    try {
      const seen: string[] = [];
      app.logs.subscribe((entry) => seen.push(entry.text));
      expect(seen).toHaveLength(1);
      expect(seen[0]).not.toContain(key);
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it('tells where a console line came from in the trace\'s app log, its URL redacted, and keeps it apart in app.logs', async () => {
    const redact = (text: string): string => text.replaceAll('hunter2', '[secret]');
    const { app, report, steps } = attempt({}, { redact });
    report({ source: 'console', level: 'warning', text: 'careful', location: { url: 'https://shop.test/app.js?t=hunter2', line: 12, column: 3 } });
    report({ source: 'console', level: 'info', text: 'no line', location: { url: 'node:internal/main' } });
    report({ source: 'console', level: 'info', text: 'no url', location: { url: '' } });
    expect(steps.appLog().map((record) => record.text)).toEqual([
      'careful (at https://shop.test/app.js?t=[secret]:12)',
      'no line (at node:internal/main)',
      'no url',
    ]);
    expect((await app.logs.snapshot())[0]).toMatchObject({ text: 'careful', location: { url: 'https://shop.test/app.js?t=[secret]', line: 12, column: 3 } });
  });
});

describe('a window screen', () => {
  function windowed() {
    const parts = attempt({ screens: {} });
    return { ...parts, context: parts.fixtures.context as WindowContext, windows: parts.fake.screens! };
  }

  it('holds the entries of its own screen: the first screen by its flag, another by its id; the app holds them all', async () => {
    const { context, windows, report, app } = windowed();
    report({ source: 'console', level: 'info', text: 'first before any listing', screenId: 'screen-1', firstScreen: true });
    report({ source: 'console', level: 'info', text: 'no screen' });
    const popupId = windows.add('Popup');
    report({ source: 'console', level: 'info', text: 'popup', screenId: popupId });
    report({ source: 'error', level: 'error', text: 'popup failed', screenId: popupId });
    report({ source: 'error', level: 'error', text: 'first failed', screenId: 'screen-1', firstScreen: true });

    expect(texts(await context.screen.logs.snapshot())).toEqual(['first before any listing']);
    expect(messages(await context.screen.errors.snapshot())).toEqual(['first failed']);
    const popup = (await context.screens({ title: 'Popup' }))[0]!;
    expect(texts(await popup.logs.snapshot())).toEqual(['popup']);
    expect(messages(await popup.errors.snapshot())).toEqual(['popup failed']);
    expect(texts(await app.logs.snapshot())).toEqual(['first before any listing', 'no screen', 'popup']);
  });

  it('keeps a closed screen\'s entries, and watches and subscribes on its own screen only', async () => {
    const { context, windows, report } = windowed();
    const popupId = windows.add('Popup');
    const popup = (await context.screens({ title: 'Popup' }))[0]!;
    const watched = popup.logs.watch();
    const seen: string[] = [];
    popup.logs.subscribe((entry) => seen.push(entry.text));
    report({ source: 'console', level: 'warning', text: 'popup says', screenId: popupId });
    report({ source: 'console', level: 'warning', text: 'first says', screenId: 'screen-1', firstScreen: true });
    await popup.close();
    expect(await popup.isClosed()).toBe(true);
    expect(texts(await popup.logs.snapshot())).toEqual(['popup says']);
    expect(texts(await watched.snapshot())).toEqual(['popup says']);
    expect(seen).toEqual(['popup says']);
    expect(await context.screen.logs.snapshot()).toMatchObject([{ text: 'first says' }]);
  });

  it('records its reads as screen steps of their own', async () => {
    const { context, steps } = windowed();
    await context.screen.logs.snapshot();
    await context.screen.errors.snapshot();
    expect(steps.all().map((step) => step.api)).toEqual(['screen.logs.snapshot', 'screen.errors.snapshot']);
  });

  it('is the only screen with logs: a screen of an engine without screens has none', () => {
    const { fixtures } = attempt();
    expect('logs' in fixtures.screen || 'errors' in fixtures.screen).toBe(false);
  });
});

describe('the attempt\'s store', () => {
  it('is one per step recorder, so a retry, a serial member, and a context each start with none', async () => {
    const first = attempt();
    first.report({ source: 'console', level: 'info', text: 'first attempt' });
    const second = attempt();
    expect(await second.app.logs.snapshot()).toEqual([]);
    second.report({ source: 'console', level: 'info', text: 'second attempt' });
    expect(texts(await second.app.logs.snapshot())).toEqual(['second attempt']);
    expect(texts(await first.app.logs.snapshot())).toEqual(['first attempt']);
  });

  it('is shared with a recorder given it, as e2e mcp\'s code on a held test reads the test\'s', () => {
    const test = new StepRecorder('attempt');
    const code = new StepRecorder('attempt', { appLogs: test.appLogs });
    test.recordAppEvent(log({ source: 'console', level: 'info', text: 'from the test' }), AT);
    expect(code.appLogs).toBe(test.appLogs);
    expect(code.appLog()).toEqual([]);
  });
});

describe('the session seam', () => {
  /** The events the session passes on, after its checks. */
  function routed(entries: readonly unknown[]): AppEvent[] {
    const session = createEngineSession({ engine: createFakeEngine().engine, targetName: 'fake' });
    const events: AppEvent[] = [];
    session.appLog.route((event) => events.push(event));
    for (const entry of entries) session.appLog.push(entry as AppLogEntry);
    return events;
  }

  it('passes the structured fields on, and nothing else an engine put on an entry', () => {
    const entry = {
      source: 'console', level: 'debug', text: 'tick', screenId: 'tab-2', firstScreen: false,
      location: { url: 'https://shop.test/app.js', line: 1, column: 2, extra: true },
      traceOnly: false, extra: 'dropped',
    };
    const error = { source: 'error', level: 'error', text: 'boom', error: { name: 'Error', message: 'boom', stack: '', cause: 'x' }, firstScreen: true, traceOnly: true };
    const untold = { source: 'error', level: 'error', error: { name: 'Error', message: 'untold', stack: '' } };
    expect(routed([entry, error, untold])).toEqual([
      { kind: 'log', entry: { source: 'console', level: 'debug', text: 'tick', screenId: 'tab-2', location: { url: 'https://shop.test/app.js', line: 1, column: 2 } } },
      { kind: 'log', entry: { source: 'error', level: 'error', text: 'boom', error: { name: 'Error', message: 'boom', stack: '' }, firstScreen: true, traceOnly: true } },
      { kind: 'log', entry: untold },
    ]);
  });

  it('drops an entry with a malformed field whole', () => {
    const base = { source: 'console', level: 'info', text: 'ok' };
    expect(routed([
      { ...base, level: 'trace' },
      { ...base, screenId: '' },
      { ...base, screenId: 7 },
      { ...base, firstScreen: 'yes' },
      { ...base, traceOnly: 1 },
      { ...base, location: 'app.js:1' },
      { ...base, location: { url: 'app.js', line: 0 } },
      { ...base, location: { url: 'app.js', column: 1.5 } },
      { ...base, location: { line: 1 } },
      { ...base, source: 'error', error: { name: 'Error', message: 'boom' } },
      { ...base, source: 'error', error: 'boom' },
      { source: 'console', level: 'info' },
      { source: 'error', level: 'error' },
      { source: 'console', level: 'error', error: { name: 'Error', message: 'boom', stack: '' } },
      base,
    ])).toEqual([{ kind: 'log', entry: base }]);
  });

  it('holds each kind apart while no recorder takes them, so warnings and debug chatter never push out an uncaught error or an info line', async () => {
    const fake = createFakeEngine({ logs: true, errors: true });
    const session = createEngineSession({ engine: fake.engine, targetName: 'fake' });
    for (let index = 0; index < 110; index += 1) session.appLog.push({ source: 'console', level: 'debug', text: `tick ${index}` });
    session.appLog.push({ source: 'console', level: 'info', text: 'ready' });
    for (let index = 0; index < 210; index += 1) session.appLog.push({ source: 'console', level: 'warning', text: `careful ${index}` });
    session.appLog.push({ source: 'error', level: 'error', text: 'boom' });

    const { app, steps } = attempt();
    session.appLog.route((event, at) => steps.recordAppEvent(event, at));
    const logs = await app.logs.snapshot();
    expect(logs.filter((entry) => entry.level === 'debug')).toHaveLength(110);
    expect(logs.filter((entry) => entry.level === 'warning')).toHaveLength(210);
    expect(logs.find((entry) => entry.level === 'info')).toMatchObject({ index: 111, text: 'ready' });
    expect(messages(await app.errors.snapshot())).toEqual(['boom']);
  });

  it('holds what arrives while let go with traceOnly as the trace\'s alone, until the next route', () => {
    const session = createEngineSession({ engine: createFakeEngine().engine, targetName: 'fake' });
    const events: AppEvent[] = [];
    const line = (text: string): AppLogEntry => ({ source: 'console', level: 'info', text });
    session.appLog.route(undefined, { traceOnly: true });
    session.appLog.push(line('between members'));
    session.appLog.navigated('navigated to /next');
    session.appLog.route((event) => events.push(event));
    session.appLog.push(line('during'));
    session.appLog.route(undefined);
    session.appLog.push(line('held'));
    session.appLog.route((event) => events.push(event));
    expect(events).toEqual([
      { kind: 'log', entry: { ...line('between members'), traceOnly: true } },
      { kind: 'navigation', line: 'navigated to /next' },
      { kind: 'log', entry: line('during') },
      { kind: 'log', entry: line('held') },
    ]);
  });

  it('reads the engine\'s logs and errors declarations', () => {
    const declared = createEngineSession({ engine: createFakeEngine({ logs: true, errors: true }).engine, targetName: 'fake' });
    const bare = createEngineSession({ engine: createFakeEngine().engine, targetName: 'fake' });
    expect([declared.reportsLogs, declared.reportsErrors, bare.reportsLogs, bare.reportsErrors]).toEqual([true, true, false, false]);
  });
});

describe('the engine contract', () => {
  const toy = (extra: Partial<Engine> = {}): Engine => ({ name: 'toy', version: '1.0.0', spiVersion: 1, platform: 'toy', ...extra });

  it('carries logs and errors onto the handle only when true, and refuses a value that is not a boolean', () => {
    expect(defineEngine(toy({ logs: true, errors: true }))).toMatchObject({ logs: true, errors: true });
    const off = defineEngine(toy({ logs: false }));
    expect([off.logs, off.errors]).toEqual([undefined, undefined]);
    expect(() => defineEngine(toy({ logs: 'yes' as never }))).toThrow(/logs must be a boolean/);
    expect(() => defineEngine(toy({ errors: 1 as never }))).toThrow(/errors must be a boolean/);
  });

  it('carries the declarations and the structured entries across the engine protocol', async () => {
    const local = defineEngine(toy({
      logs: true,
      errors: true,
      startAttempt: async (context) => {
        context.appLog({ source: 'console', level: 'debug', text: 'tick', screenId: 'tab-1', firstScreen: true, location: { url: 'https://shop.test/app.js', line: 3, column: 7 } });
        context.appLog({ source: 'error', level: 'error', text: 'TypeError: x', error: { name: 'TypeError', message: 'x', stack: 'TypeError: x\n    at f' } });
        context.appLog({ source: 'system', level: 'warning', text: 'engine notice', traceOnly: true });
      },
      endAttempt: async () => {},
    }));
    const manifest = describeEngine(local);
    expect(manifest).toMatchObject({ logs: true, errors: true });
    const remote = connectEngine({ manifest, transport: loopbackTransport(local) });
    expect([remote.logs, remote.errors]).toEqual([true, true]);

    const received: AppLogEntry[] = [];
    await remote.init!(initInfo());
    await remote.startAttempt!({
      attemptId: 'attempt-1', artifactsDir: tmpdir(), signal: new AbortController().signal,
      resolveSecret: async () => '', appLog: (entry) => received.push(entry), navigation: () => {}, environment: () => {},
    });
    await expect.poll(() => received.length).toBe(3);
    expect(received).toEqual([
      { source: 'console', level: 'debug', text: 'tick', screenId: 'tab-1', firstScreen: true, location: { url: 'https://shop.test/app.js', line: 3, column: 7 } },
      { source: 'error', level: 'error', text: 'TypeError: x', error: { name: 'TypeError', message: 'x', stack: 'TypeError: x\n    at f' } },
      { source: 'system', level: 'warning', text: 'engine notice', traceOnly: true },
    ]);
    const cleanup = { signal: new AbortController().signal, timeoutMs: 1_000 };
    await remote.endAttempt!(cleanup);
    await remote.dispose!(cleanup);
  });

  it('refuses a server whose logs or errors declaration differs from the declared manifest', async () => {
    const local = defineEngine(toy({ logs: true }));
    const { logs: _logs, ...announced } = describeEngine(local);
    const remote = connectEngine({ manifest: { ...announced, errors: true }, transport: loopbackTransport(local) });
    await expect(remote.init!(initInfo())).rejects.toThrow(
      /logs is true, declared false; errors is false, declared true/,
    );
  });
});

describe('the failOnAppError failure', () => {
  it('is none until an error nothing caught arrives: console errors, engine notices, and errors after the attempt ended do not count', () => {
    const { report, steps } = attempt();
    report({ source: 'console', level: 'error', text: 'logged, not thrown' });
    report({ source: 'error', level: 'error', text: 'engine notice', traceOnly: true });
    expect(uncaughtAppErrorFailure([steps.appLogs])).toBeUndefined();
    steps.appLogs.close();
    report({ source: 'error', level: 'error', text: 'too late' });
    expect(uncaughtAppErrorFailure([steps.appLogs])).toBeUndefined();
  });

  it('counts every error, the ones the cap dropped too, and quotes the first that arrived, one bounded line each', () => {
    const { report, steps } = attempt();
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'TypeError', message: 'first line\nsecond line', stack: '' } });
    report({ source: 'error', level: 'error', text: 'Uncaught (in promise) no name' });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'RangeError', message: 'y'.repeat(400), stack: '' } });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'Error', message: 'fourth', stack: '' } });
    const appError = uncaughtAppErrorFailure([steps.appLogs]);
    expect(appError).toMatchObject({ code: 'APP_ERROR', category: 'test' });
    expect(appError?.message).toBe(
      `the app threw 4 errors nothing caught, and failOnAppError is on: "TypeError: first line"; "Uncaught (in promise) no name"; "RangeError: ${'y'.repeat(228)}..."; and 1 more. Read them with app.errors, or set failOnAppError: false on a test that expects them`,
    );

    const many = attempt();
    for (let index = 0; index < 501; index += 1) many.report({ source: 'error', level: 'error', text: `error ${index}` });
    expect(uncaughtAppErrorFailure([many.steps.appLogs])?.message).toMatch(/^the app threw 501 errors nothing caught, and failOnAppError is on: "error 0"; "error 1"; "error 2"; and 498 more\./);
  });

  it('reads every context of the test, oldest error first', () => {
    const own = attempt();
    const made = attempt();
    made.report({ source: 'error', level: 'error', text: 'made first' }, '2026-01-01T00:00:01.000Z');
    own.report({ source: 'error', level: 'error', text: 'own second' }, '2026-01-01T00:00:02.000Z');
    made.steps.appLogs.close();
    expect(uncaughtAppErrorFailure([own.steps.appLogs, made.steps.appLogs])?.message).toMatch(/^the app threw 2 errors nothing caught, and failOnAppError is on: "made first"; "own second"\./);
  });

  it('redacts with what the attempt knows when it fails, a secret that spans the name and message too', () => {
    const known = new Set<string>();
    const redact = (text: string): string => [...known].reduce((each, secret) => each.replaceAll(secret, '[secret]'), text);
    const { report, steps } = attempt({}, { redact });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'Error', message: 'hunter2 failed', stack: 'Error: hunter2 failed' } });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'Token', message: 'abc: def', stack: '' } });

    // Learned after both errors arrived.
    known.add('hunter2');
    known.add('Token: abc');
    expect(uncaughtAppErrorFailure([steps.appLogs])?.message).toMatch(/^the app threw 2 errors nothing caught, and failOnAppError is on: "Error: \[secret\] failed"; "\[secret\]: def"\./);
  });
});
