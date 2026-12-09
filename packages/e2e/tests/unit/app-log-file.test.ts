/**
 * An attempt's app log file: what `app.logs` and `app.errors` kept, one
 * JSON object per line by index, redacted with what the attempt knows when
 * it is written, each text field cut past its cap, and no file at all for
 * an attempt that kept nothing.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppLogStore, writeAppLogFile, type AppLogLine } from '@e2e-dev/core/lib/run/log-stream';

const AT = '2026-01-01T00:00:00.000Z';
const CAP = 65_536;

let dir: string | undefined;

afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

/** A fresh directory to write into. */
function artifactsDir(): string {
  dir = mkdtempSync(path.join(tmpdir(), 'e2e-app-log-'));
  return dir;
}

/** The file at `relative` under `root`, one parsed object per line. */
function read(root: string, relative: string | undefined): unknown[] {
  return readFileSync(path.join(root, relative ?? ''), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line): unknown => JSON.parse(line));
}

/** A redactor that replaces each value in `known`, read when it is called. */
function redactorOf(known: Set<string>): (text: string) => string {
  return (text) => [...known].reduce((each, secret) => each.replaceAll(secret, '[secret]'), text);
}

describe('AppLogStore.lines', () => {
  it('returns the console entries and errors together, by index, each told by kind', () => {
    const store = new AppLogStore((text) => text);
    store.push({ source: 'console', level: 'info', text: 'chatter' }, AT);
    store.push({ source: 'error', level: 'error', text: 'x', error: { name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x is undefined' } }, AT);
    store.push({ source: 'console', level: 'error', text: 'failed', location: { url: 'https://shop.test/app.js', line: 4 } }, AT);
    store.push({ source: 'network', level: 'error', text: 'GET /api 500' }, AT);

    expect(store.lines()).toEqual([
      { kind: 'log', index: 1, at: AT, level: 'info', text: 'chatter' },
      { kind: 'error', index: 2, at: AT, name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x is undefined' },
      { kind: 'log', index: 3, at: AT, level: 'error', text: 'failed', location: { url: 'https://shop.test/app.js', line: 4 } },
    ]);
  });

  it('redacts with what the attempt knows when it is read', () => {
    const known = new Set<string>();
    const store = new AppLogStore(redactorOf(known));
    store.push({ source: 'console', level: 'info', text: 'token hunter2' }, AT);

    known.add('hunter2');
    expect(store.lines()).toEqual([{ kind: 'log', index: 1, at: AT, level: 'info', text: 'token [secret]' }]);
  });
});

describe('writeAppLogFile', () => {
  it('writes one JSON object per line under logs/, named after the context', async () => {
    const root = artifactsDir();
    const lines: AppLogLine[] = [
      { kind: 'log', index: 1, at: AT, level: 'debug', text: 'line one\nline two', location: { url: 'https://shop.test/app.js', line: 3, column: 7 } },
      { kind: 'error', index: 2, at: AT, name: 'RangeError', message: 'out of range', stack: 'RangeError: out of range\n    at f (app.js:1:1)' },
    ];

    const relative = await writeAppLogFile(root, 'made~2', lines, (text) => text);

    expect(relative).toBe('logs/made~2.jsonl');
    expect(readFileSync(path.join(root, 'logs/made~2.jsonl'), 'utf8').split('\n')).toHaveLength(3);
    expect(read(root, relative)).toEqual(lines);
  });

  it('keeps a file already at its path, such as one the engine wrote, and takes the next free name', async () => {
    const root = artifactsDir();
    mkdirSync(path.join(root, 'logs'));
    writeFileSync(path.join(root, 'logs/default.jsonl'), 'the engine\'s own\n');
    writeFileSync(path.join(root, 'logs/default~2.jsonl'), 'another\n');

    const relative = await writeAppLogFile(root, 'default', [{ kind: 'log', index: 1, at: AT, level: 'info', text: 'ours' }], (text) => text);

    expect(relative).toBe('logs/default~3.jsonl');
    expect(read(root, relative)).toEqual([{ kind: 'log', index: 1, at: AT, level: 'info', text: 'ours' }]);
    expect(readFileSync(path.join(root, 'logs/default.jsonl'), 'utf8')).toBe('the engine\'s own\n');
    expect(readFileSync(path.join(root, 'logs/default~2.jsonl'), 'utf8')).toBe('another\n');
  });

  it('fails when the directory cannot be made, writing nothing', async () => {
    const root = artifactsDir();
    writeFileSync(path.join(root, 'logs'), 'a file where the directory goes');

    await expect(writeAppLogFile(root, 'default', [{ kind: 'log', index: 1, at: AT, level: 'info', text: 'ours' }], (text) => text)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(readFileSync(path.join(root, 'logs'), 'utf8')).toBe('a file where the directory goes');
  });

  it('writes nothing for no lines', async () => {
    const root = artifactsDir();

    expect(await writeAppLogFile(root, 'default', [], (text) => text)).toBeUndefined();
    expect(existsSync(path.join(root, 'logs'))).toBe(false);
  });

  it('redacts every text field again as it writes, a secret that spans an error\'s name and message included', async () => {
    const root = artifactsDir();
    const known = new Set<string>();
    const store = new AppLogStore(redactorOf(known));
    store.push({ source: 'console', level: 'info', text: 'token hunter2', location: { url: 'https://shop.test/?t=hunter2' } }, AT);
    store.push({ source: 'error', level: 'error', text: 'x', error: { name: 'Token', message: 'abc failed', stack: 'Token: abc failed' } }, AT);
    // Read before the attempt learned the secrets: the writer's own redactor knows them.
    const lines = store.lines();

    known.add('hunter2');
    known.add('Token: abc');
    const relative = await writeAppLogFile(root, 'default', lines, redactorOf(known));

    expect(read(root, relative)).toEqual([
      { kind: 'log', index: 1, at: AT, level: 'info', text: 'token [secret]', location: { url: 'https://shop.test/?t=[secret]' } },
      { kind: 'error', index: 2, at: AT, name: '', message: '[secret] failed', stack: '[secret] failed' },
    ]);
  });

  it('cuts a text field past its cap after redacting it, saying how much it left out', async () => {
    const root = artifactsDir();
    const long = `${'x'.repeat(CAP - 1)}hunter2${'y'.repeat(10)}`;
    const relative = await writeAppLogFile(root, 'default', [{ kind: 'log', index: 1, at: AT, level: 'info', text: long }], (text) => text.replaceAll('hunter2', 'S'));

    expect(read(root, relative)).toEqual([{ kind: 'log', index: 1, at: AT, level: 'info', text: `${'x'.repeat(CAP - 1)}S…[cut: 10 more characters]` }]);
  });

  it('cuts each of an error\'s fields on its own, never inside a character', async () => {
    const root = artifactsDir();
    const stack = `${'s'.repeat(CAP - 1)}😀 rest`;
    const relative = await writeAppLogFile(root, 'default', [{ kind: 'error', index: 1, at: AT, name: 'Error', message: 'm'.repeat(CAP + 5), stack }], (text) => text);

    expect(read(root, relative)).toEqual([
      { kind: 'error', index: 1, at: AT, name: 'Error', message: `${'m'.repeat(CAP)}…[cut: 5 more characters]`, stack: `${'s'.repeat(CAP - 1)}…[cut: 7 more characters]` },
    ]);
  });
});
