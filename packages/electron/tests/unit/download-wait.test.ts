import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { EngineEvent } from '@e2e-dev/core/engine';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { AppDownload } from '../../src/app-process.ts';
import type { ElectronSurface } from '../../src/surface.ts';
import { call, testSurface } from './helpers/surface.ts';

/** Copies of a source whose name holds `stalled` never finish, as on a disk that stopped answering. */
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    copyFile: (from: import('node:fs').PathLike, to: import('node:fs').PathLike) =>
      String(from).includes('stalled') ? new Promise<void>(() => undefined) : fs.copyFile(from, to),
  };
});

/** A surface whose app lists its downloads through `downloads`. */
function surfaceWith(downloads: () => Promise<readonly AppDownload[]>, onEvent?: (event: EngineEvent) => void): ElectronSurface {
  const surface = testSurface(onEvent === undefined ? {} : { onEvent });
  Object.assign(Reflect.get(surface, 'app') as object, { downloads });
  return surface;
}

describe('electron.waitForDownload with no download', () => {
  it('times out as no download, not as an app that did not answer, when the app answers each read in a few milliseconds', async () => {
    // The last read starts at the deadline, with a millisecond to answer in: fewer than this app takes.
    const surface = surfaceWith(() => new Promise((resolve) => setTimeout(() => resolve([]), 5)));
    await expect(surface.waitForDownload(() => Promise.resolve(), call(300))).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringMatching(/^no download finished within 300ms; the trigger resolved after \d+ms$/),
    });
  });

  it('says the app did not answer when a read with time left gets no answer', async () => {
    let reads = 0;
    // The first read answers; every later one hangs, as a main process stuck in a loop does.
    const surface = surfaceWith(() => (reads++ === 0 ? Promise.resolve([]) : new Promise(() => undefined)));
    await expect(surface.waitForDownload(() => Promise.resolve(), call(300))).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: 'no download finished within 300ms: the app\'s main process did not answer',
    });
  });
});

describe('electron.waitForDownload with a finished download', () => {
  /** A surface whose first read lists nothing and every later one lists `finished`. */
  const finishing = (finished: AppDownload, events: EngineEvent[]): ElectronSurface => {
    let reads = 0;
    return surfaceWith(() => Promise.resolve(reads++ === 0 ? [] : [finished]), (event) => events.push(event));
  };

  it('hands core a copy of the file and the test the app\'s own', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'e2e-electron-download-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const saved = path.join(dir, 'report.csv');
    writeFileSync(saved, 'a,b');
    const events: EngineEvent[] = [];
    const surface = finishing({ filename: 'report.csv', path: saved, state: 'completed' }, events);
    expect(await surface.waitForDownload(() => Promise.resolve(), call(2_000))).toEqual({ path: saved, suggestedFilename: 'report.csv' });
    expect(events).toEqual([{ type: 'download', path: expect.stringMatching(/001-report\.csv$/), suggestedFilename: 'report.csv' }]);
    expect(existsSync((events[0] as { path: string }).path)).toBe(true);
  });

  it('still returns a completed download whose copy for the report fails, and reports none', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'e2e-electron-download-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    // The app saved it and it went away before the copy: the copy fails, the download stays finished.
    const gone = path.join(dir, 'gone.csv');
    const events: EngineEvent[] = [];
    const surface = finishing({ filename: 'gone.csv', path: gone, state: 'completed' }, events);
    expect(await surface.waitForDownload(() => Promise.resolve(), call(2_000))).toEqual({ path: gone, suggestedFilename: 'gone.csv' });
    expect(events).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('cuts a long suggested name for the copy, keeping its extension', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'e2e-electron-download-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const saved = path.join(dir, 'saved.csv');
    writeFileSync(saved, 'a,b');
    const long = `${'r'.repeat(300)}.csv`;
    const events: EngineEvent[] = [];
    const surface = finishing({ filename: long, path: saved, state: 'completed' }, events);
    expect(await surface.waitForDownload(() => Promise.resolve(), call(2_000))).toEqual({ path: saved, suggestedFilename: long });
    const copy = path.basename((events[0] as { path: string }).path);
    expect(copy).toHaveLength(200);
    expect(copy).toMatch(/^001-r+\.csv$/);
    expect(existsSync((events[0] as { path: string }).path)).toBe(true);
  });

  it('gives up the report\'s copy at the wait\'s deadline when copying never ends', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'e2e-electron-download-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const saved = path.join(dir, 'stalled.csv');
    writeFileSync(saved, 'a,b');
    const events: EngineEvent[] = [];
    const surface = finishing({ filename: 'stalled.csv', path: saved, state: 'completed' }, events);
    const started = Date.now();
    expect(await surface.waitForDownload(() => Promise.resolve(), call(500))).toEqual({ path: saved, suggestedFilename: 'stalled.csv' });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(events).toEqual([]);
  });
});
