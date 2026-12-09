/**
 * Per test file: a temp directory of its own, so the session lock files one
 * file's engines take never meet another file's running in parallel. It
 * imports nothing from the package: a test file's `vi.mock` must still apply
 * to the modules it loads.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

const original = process.env['TMPDIR'];
const isolated = mkdtempSync(path.join(tmpdir(), 'e2e-mobile-unit-'));
process.env['TMPDIR'] = isolated;

afterAll(() => {
  if (original === undefined) delete process.env['TMPDIR'];
  else process.env['TMPDIR'] = original;
  rmSync(isolated, { recursive: true, force: true });
});
