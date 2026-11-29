import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { performOnNode, type ActionContext } from '../../src/actions.ts';
import type { Budget } from '../../src/budget.ts';
import type { AppWindow } from '../../src/windows.ts';

const made: string[] = [];

afterEach(() => {
  for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** setInputFiles on a node, with no window: the paths are checked before the page is touched. */
function upload(paths: readonly string[]): Promise<void> {
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'e2e-electron-actions-'));
  made.push(projectRoot);
  const budget = { operation: {}, waits: {} } as unknown as Budget;
  return performOnNode({ projectRoot } as ActionContext, {} as AppWindow, 1, { kind: 'setInputFiles', paths }, budget);
}

describe('setInputFiles', () => {
  it('refuses a path the file system cannot read as the test\'s argument, as a missing file', async () => {
    await expect(upload(['missing.txt'])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/no file at/) });
    // ENAMETOOLONG on macOS and Linux; Windows reads a long name as missing.
    await expect(upload(['x'.repeat(300)])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});
