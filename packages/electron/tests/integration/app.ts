/**
 * A real Electron app for each test, started through the public API as a
 * program on `@e2e-dev/core` starts one. Each app gets a folder of its own,
 * removed after the test.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { launch, type EngineOverridesOf, type LaunchOptions } from '@e2e-dev/core';
import { electron, type ElectronEngine } from '@e2e-dev/electron/engine';
import { electronBinary } from './electron-binary.ts';

/** What an app's folder holds beside its main script and its `package.json`. */
type AppFolder = {
  /** Files by their path in the folder, with `/` between parts. */
  readonly files?: Readonly<Record<string, string>>;
  /** A shell script the engine starts in place of the Electron binary, as it starts a packaged app's own binary. */
  readonly executable?: string;
};

const directories: string[] = [];

afterEach(() => {
  // On Windows the files of an app that just quit stay locked for a moment, so the removal retries.
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/**
 * Writes an app whose main process runs `main`, with `app` and
 * `BrowserWindow` in scope, and launches it. The app is not open yet:
 * `context.app.open()` starts it. `options` go to `launch()` as they are,
 * and `folder` adds files to the app's folder.
 */
export async function launchApp(main: string, options: Omit<LaunchOptions<EngineOverridesOf<ElectronEngine>>, 'cwd'> = {}, folder: AppFolder = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-'));
  directories.push(directory);

  writeFileSync(path.join(directory, 'main.js'), `const { app, BrowserWindow } = require('electron');\n${main}\n`);
  writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'electron-test', main: 'main.js' }));

  for (const [name, content] of Object.entries(folder.files ?? {})) {
    mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    writeFileSync(path.join(directory, name), content);
  }

  if (folder.executable !== undefined) {
    writeFileSync(path.join(directory, 'executable'), folder.executable, { mode: 0o755 });
  }

  const executablePath = folder.executable === undefined ? electronBinary() : path.join(directory, 'executable');

  return await launch(electron({ executablePath }), { app: { appPath: '.' }, timeout: 20_000, ...options, cwd: directory });
}

/** A new empty folder of the test's own, removed after the test as an app's folder is. */
export function tempFolder(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-'));
  directories.push(directory);

  return directory;
}

/** A URL that shows `html`, for `loadURL` in an app's main process. */
export function dataUrl(html: string): string {
  return `data:text/html,${encodeURIComponent(html)}`;
}
