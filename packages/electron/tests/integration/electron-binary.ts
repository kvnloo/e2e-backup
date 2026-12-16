/**
 * The Electron binary the integration tests start: the one this package's
 * `electron` dev dependency installs. Electron downloads it on first use, so
 * the suite's global setup fetches it once, before test files that run side
 * by side would each start a download of their own. The setup resolves the
 * ffmpeg that records video the same way, and hands its path to the tests,
 * which decode their videos' frames with it.
 */

import path from 'node:path';
import type { TestProject } from 'vitest/node';
import { ensureElectronBinary, resolveExecutable } from '../../src/executable.ts';
import { ensureFfmpeg } from '../../src/ffmpeg.ts';

declare module 'vitest' {
  // An interface, as the declaration merges into vitest's own.
  export interface ProvidedContext {
    /** The ffmpeg the engine records video with: `E2E_FFMPEG_PATH`, else the one it finds or downloads. */
    ffmpeg: string;
  }
}

const packageRoot = path.resolve(import.meta.dirname, '../..');

export function electronBinary(): string {
  return resolveExecutable(packageRoot, undefined, process.env);
}

/** The process's environment as a launch takes it, without what would start Electron as plain Node.js. */
export function launchEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && key !== 'ELECTRON_RUN_AS_NODE' && key !== 'NODE_OPTIONS') env[key] = value;
  return env;
}

export default async function setup(project: TestProject): Promise<void> {
  await ensureElectronBinary(packageRoot, undefined, process.env, (line) => console.log(line), new AbortController().signal);

  project.provide('ffmpeg', await ensureFfmpeg(process.env, new AbortController().signal));
}
