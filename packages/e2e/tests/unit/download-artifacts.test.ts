/** Downloads as an attempt keeps them: numbered names that never repeat in a shared directory, and only allow-listed extensions. */

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TargetSession } from '@e2e-dev/core/lib/engine/surface';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { createAttemptArtifacts } from '@e2e-dev/core/lib/run/artifacts';
import { routeDownloads } from '@e2e-dev/core/lib/run/downloads';
import type { ArtifactSink } from '@e2e-dev/core/lib/run/fixtures';

/** What the next move does: as the platform does, or as across two devices, where the source cannot be removed after the copy. */
const moves = vi.hoisted(() => ({ acrossDevices: false }));

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    renameSync: (from: import('node:fs').PathLike, to: import('node:fs').PathLike) => {
      if (moves.acrossDevices) throw Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' });
      fs.renameSync(from, to);
    },
    rmSync: (target: import('node:fs').PathLike, options?: import('node:fs').RmOptions) => {
      if (moves.acrossDevices && String(target).includes('engine-source')) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
      fs.rmSync(target, options);
    },
  };
});

type Download = { readonly path: string; readonly suggestedFilename?: string };

const scratch: string[] = [];
afterEach(() => {
  moves.acrossDevices = false;
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function directory(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-downloads-'));
  scratch.push(dir);
  return dir;
}

/** A session whose downloads route to a sink over `dir`; `push` hands it one, and `registered` lists each path registered. */
function routed(dir: string) {
  let sink: ((download: Download) => void) | undefined;
  const session = { downloads: { push: (download: Download) => sink?.(download), route: (next: typeof sink) => void (sink = next) } };
  const registered: string[] = [];
  const artifacts: Pick<ArtifactSink, 'dir' | 'register'> = {
    dir,
    register: (_kind, relative) => {
      registered.push(relative);
      return `a${registered.length}`;
    },
  };
  routeDownloads(session as unknown as TargetSession, artifacts as ArtifactSink, () => undefined);
  return { push: (download: Download) => session.downloads.push(download), registered };
}

/** The names each suggested filename is kept under, routed one after another into a fresh directory. */
function keptNames(suggested: readonly string[]): string[] {
  const { push, registered } = routed(directory());
  for (const name of suggested) push({ path: written('payload', name), suggestedFilename: name });
  return registered.map((relative) => path.basename(relative));
}

/** A file the engine wrote, outside the artifact directory. */
function written(name: string, text: string): string {
  const file = path.join(directory(), name);
  writeFileSync(file, text);
  return file;
}

describe('download artifacts', () => {
  it('numbers downloads past what the shared directory holds, so a second serial member never overwrites the first', () => {
    const shared = directory();
    const first = routed(shared);
    first.push({ path: written('a.csv', 'first'), suggestedFilename: 'a.csv' });
    first.push({ path: written('b.csv', 'second'), suggestedFilename: 'b.csv' });
    // The next member of the group routes the same session into the same directory afresh.
    const second = routed(shared);
    second.push({ path: written('c.csv', 'third'), suggestedFilename: 'c.csv' });
    expect([...first.registered, ...second.registered]).toEqual([path.join('downloads', '001.csv'), path.join('downloads', '002.csv'), path.join('downloads', '003.csv')]);
    expect(readdirSync(path.join(shared, 'downloads')).toSorted()).toEqual(['001.csv', '002.csv', '003.csv']);
    expect(readFileSync(path.join(shared, 'downloads', '001.csv'), 'utf8')).toBe('first');
    expect(readFileSync(path.join(shared, 'downloads', '003.csv'), 'utf8')).toBe('third');
  });

  it('keeps only an allow-listed extension, so a page cannot put a secret into a report path', () => {
    expect(keptNames(['report.CSV', 'invoice.pdf', 'token.sk_live_51Habc', 'dump.ghp1234567890abcd', '..', 'noextension'])).toEqual([
      '001.csv',
      '002.pdf',
      '003',
      '004',
      '005',
      '006',
    ]);
    const dir = directory();
    const { push, registered } = routed(dir);
    push({ path: written('x', 'x'), suggestedFilename: 'secret.AKIAIOSFODNN7EXAMPLE' });
    expect(registered).toEqual([path.join('downloads', '001')]);
    expect(existsSync(path.join(dir, 'downloads', '001'))).toBe(true);
  });

  it('keeps an allow-listed extension that is the whole name, so a `.txt` download is still scanned for secrets', async () => {
    expect(keptNames(['.txt', '.CSV', '/tmp/dl/.json', '.html', '.sk_live_51Habc'])).toEqual(['001.txt', '002.csv', '003.json', '004.html', '005']);
    const secret = 'dotfile-download-secret-7731';
    const ledger = new SecretLedger([['api-key', secret]]);
    const artifacts = createAttemptArtifacts({ artifactsRoot: directory(), segments: ['web', 'test-1', 'attempt-0'], attemptId: 'attempt-1', ledger: () => ledger });
    let sink: ((download: Download) => void) | undefined;
    const session = { downloads: { route: (next: typeof sink) => void (sink = next) } };
    routeDownloads(session as unknown as TargetSession, artifacts.sink, () => undefined);
    sink?.({ path: written('payload', `token=${secret}\n`), suggestedFilename: '.txt' });
    await artifacts.settle();
    const [record] = artifacts.records;
    expect(record).toMatchObject({ kind: 'download', mediaType: 'text/plain', path: 'web/test-1/attempt-0/downloads/001.txt', redaction: 'complete' });
    const stored = readFileSync(path.join(artifacts.dir, 'downloads', '001.txt'), 'utf8');
    expect(stored).not.toContain(secret);
  });

  it('removes the claimed placeholder when the move fails, so a lost download never registers as an empty file', () => {
    const dir = directory();
    const { push, registered } = routed(dir);
    push({ path: path.join(directory(), 'vanished.csv'), suggestedFilename: 'vanished.csv' });
    expect(registered).toHaveLength(1);
    expect(readdirSync(path.join(dir, 'downloads'))).toEqual([]);
    expect(existsSync(path.join(dir, registered[0]!))).toBe(false);
  });

  it('never measures a failed download as the next one that takes its freed number', async () => {
    const artifacts = createAttemptArtifacts({ artifactsRoot: directory(), segments: ['web', 'test-1', 'attempt-0'], attemptId: 'attempt-1' });
    let sink: ((download: Download) => void) | undefined;
    const session = { downloads: { route: (next: typeof sink) => void (sink = next) } };
    routeDownloads(session as unknown as TargetSession, artifacts.sink, () => undefined);
    sink?.({ path: path.join(directory(), 'vanished.csv'), suggestedFilename: 'vanished.csv' });
    sink?.({ path: written('kept.csv', 'kept'), suggestedFilename: 'kept.csv' });
    await artifacts.settle();
    const [failed, kept] = artifacts.records;
    expect(failed).toMatchObject({ kind: 'download', mediaType: 'text/csv', redaction: 'incomplete' });
    expect(failed).not.toHaveProperty('path');
    expect(failed).not.toHaveProperty('size');
    expect(failed).not.toHaveProperty('sha256');
    expect(kept).toMatchObject({ kind: 'download', path: 'web/test-1/attempt-0/downloads/001.csv', size: 4 });
  });

  it('keeps a download copied across devices when its source cannot be removed after', () => {
    const dir = directory();
    const { push, registered } = routed(dir);
    const source = written('engine-source.csv', 'copied');
    moves.acrossDevices = true;
    push({ path: source, suggestedFilename: 'report.csv' });
    moves.acrossDevices = false;
    expect(registered).toEqual([path.join('downloads', '001.csv')]);
    expect(readFileSync(path.join(dir, 'downloads', '001.csv'), 'utf8')).toBe('copied');
  });
});
