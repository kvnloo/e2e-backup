import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { electron } from '../../src/engine.ts';
import type { ElectronSurface } from '../../src/surface.ts';
import { checkCwd, checkLaunchArguments, checkLaunchOptions, ownedArgument, resolveOptions } from '../../src/options.ts';

describe('electron()', () => {
  it('declares the capabilities of a Chromium window driven over the DevTools protocol', () => {
    const engine = electron();
    expect(engine.name).toBe('electron');
    expect(engine.platform).toBe('electron');
    expect(engine.spiVersion).toBe(2);
    expect([...engine.capabilities]).toEqual(expect.arrayContaining(['observation', 'actions', 'location', 'pointer', 'keyboard', 'artifacts']));
    expect(engine.actions?.kinds).toContain('setInputFiles');
    expect(engine.actions?.kinds).toContain('setInputFilePayloads');
    expect(engine.actions?.modifiers).toBe(true);
    expect(engine.pointerActions?.kinds).toContain('swipeTo');
    expect([...engine.capabilities]).toEqual(expect.arrayContaining(['computed-style', 'viewport-intersection']));
    expect(engine.artifacts?.startVideo).toBeTypeOf('function');
    expect(engine.artifacts?.stopVideo).toBeTypeOf('function');
    expect(engine.back).toBeTypeOf('function');
    expect(engine.restart).toBeTypeOf('function');
    expect(engine.reset).toBeTypeOf('function');
    expect(engine.flush).toBeTypeOf('function');
    expect(engine.info).toBeTypeOf('function');
    // No `navigate`: the app loads its own pages, so the runner serves app.open() with restart.
    expect(engine.navigate).toBeUndefined();
    // Its windows are screens a call can name; only the app opens one.
    expect([...engine.capabilities]).toContain('screens');
    expect(engine.screens?.list).toBeTypeOf('function');
    expect(engine.screens?.focus).toBeTypeOf('function');
    expect(engine.screens?.close).toBeTypeOf('function');
    expect(engine.screens?.open).toBeUndefined();
    expect(engine.extend).toBeTypeOf('function');
  });

  it('needs app.appPath unless a packaged app names its own, and names the app by it', () => {
    expect(() => electron().validate?.({}, {})).toThrow(/needs app\.appPath/);
    expect(electron().validate?.({ appPath: './app/' }, {})).toEqual({ appIdentity: 'app/' });
    expect(electron().validate?.({ appPath: `apps${path.sep}desktop${path.sep}.${path.sep}main.js` }, {})).toEqual({ appIdentity: 'apps/desktop/main.js' });
    // A packaged app's executable path is where this machine installed it, not the app.
    expect(electron({ executablePath: '/Applications/My App.app/Contents/MacOS/My App' }).validate?.({}, {})).toEqual({});
  });

  it('refuses app fields an Electron app has no use for, and a file for its URL', () => {
    expect(() => electron().validate?.({ appPath: '.', url: 'http://localhost:3000' }, {})).toThrow(/loads its own pages/);
    expect(() => electron().validate?.({ appPath: '.', url: 'file:///tmp/index.html' }, { fileApp: true })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/loads its own pages/) }));
    expect(() => electron().validate?.({ bundleId: 'com.example.app' }, {})).toThrow(/app\.bundleId/);
    expect(() => electron().validate?.({ appPath: '.', permissions: { camera: 'granted' } }, {})).toThrow(/app\.permissions/);
    expect(() => electron().validate?.({ appPath: '.', launchArguments: ['--user-data-dir=/tmp/shared'] }, {})).toThrow(/--user-data-dir/);
    expect(() => electron().validate?.({ appPath: '.', launchArguments: { lang: 'de' } }, {})).toThrow(/list of strings/);
  });

  it('opens handles that each launch an app of their own, on a user-data directory of their own', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'e2e-electron-worker-'));
    const binary = path.join(root, process.platform === 'win32' ? 'electron.exe' : 'electron');
    writeFileSync(binary, '', { mode: 0o755 });
    try {
      const engine = electron({ executablePath: binary });
      const signal = new AbortController().signal;
      const worker = await engine.start({ app: { declared: {} }, projectRoot: root, headed: false, signal, onNotice: () => undefined });
      const first = await worker.open({ signal });
      const second = await worker.open({ signal });
      const [one, two] = [(first as ElectronSurface).dataDirectory(), (second as ElectronSurface).dataDirectory()];
      expect(one).not.toBe(two);
      expect(existsSync(one) && existsSync(two)).toBe(true);
      await first.dispose({ signal });
      expect(existsSync(one)).toBe(false);
      expect(existsSync(two)).toBe(true);
      // The worker closes what it opened and the test did not.
      await worker.dispose({ signal });
      expect(existsSync(two)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('resolveOptions', () => {
  it('applies the defaults', () => {
    expect(resolveOptions(undefined)).toEqual({ env: {}, testIdAttribute: 'data-testid', settleMs: 100 });
    expect(resolveOptions({ settle: false }).settleMs).toBe(0);
  });

  it('refuses unknown keys and values of the wrong shape at config load', () => {
    expect(() => resolveOptions({ headless: true } as never)).toThrow(/headless/);
    // Removed options: launch switches are the target's app.launchArguments, and app.open() takes the config's timeout.
    expect(() => resolveOptions({ args: ['--disable-gpu'] } as never)).toThrow(/args/);
    expect(() => resolveOptions({ launchTimeout: 1000 } as never)).toThrow(/launchTimeout/);
    expect(() => resolveOptions({ dialogs: 'accept' } as never)).toThrow(/dialogs/);
    expect(() => checkLaunchArguments(['--user-data-dir=/tmp/x'])).toThrow(/app\.launchArguments must not set --user-data-dir/);
    // The engine opens the inspector and the DevTools pipe itself; a fixed port also collides between workers.
    expect(() => checkLaunchArguments(['--inspect=9229'])).toThrow(/--inspect/);
    expect(() => checkLaunchArguments(['--remote-debugging-port=9222'])).toThrow(/--remote-debugging-port/);
    expect(() => checkLaunchArguments(['--lang=de', '--no-update-check'])).not.toThrow();
    expect(() => resolveOptions({ env: { ELECTRON_RUN_AS_NODE: '1' } })).toThrow(/ELECTRON_RUN_AS_NODE/);
    // Windows reads a variable's name in any case.
    expect(() => resolveOptions({ env: { electron_run_as_node: '1' } })).toThrow(/electron_run_as_node/);
    expect(() => resolveOptions({ env: { Node_Options: '--inspect' } })).toThrow(/Node_Options/);
    expect(() => resolveOptions({ env: { A: 1 } } as never)).toThrow(/string value/);
    expect(() => resolveOptions({ testIdAttribute: 'data test' })).toThrow(/testIdAttribute/);
    expect(() => resolveOptions(null as never)).toThrow(/must be an object/);
    expect(() => resolveOptions({ cwd: '' })).toThrow(/electron\(\{ cwd \}\) must be a path/);
    expect(resolveOptions({ cwd: 'app' }).cwd).toBe('app');
  });

  it('refuses empty variable names and variable names holding =', () => {
    expect(() => resolveOptions({ env: { '': '1' } })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/empty variable name/) }));
    expect(() => resolveOptions({ env: { 'NODE_OPTIONS=--inspect': '1' } })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/variable name containing "="/) }));
    let withSecretKey = '';
    try {
      resolveOptions({ env: { 'secret-pad==': '1' } });
    } catch (error) {
      withSecretKey = (error as Error).message;
    }
    expect(withSecretKey).toMatch(/must not have a variable name containing "="/);
    expect(withSecretKey).not.toContain('secret-pad');
    let withValueAfterEq = '';
    try {
      resolveOptions({ env: { 'A=secret-value': '1' } });
    } catch (error) {
      withValueAfterEq = (error as Error).message;
    }
    expect(withValueAfterEq).toMatch(/must not have a variable name containing "="/);
    expect(withValueAfterEq).not.toContain('secret-value');
  });

  it('refuses a cwd that names no directory, from the project root', () => {
    const root = import.meta.dirname;
    expect(() => checkCwd('electron({ cwd })', root, '.', 'INVALID_CONFIG')).not.toThrow();
    expect(() => checkCwd('electron({ cwd })', root, undefined, 'INVALID_CONFIG')).not.toThrow();
    expect(() => checkCwd('electron({ cwd })', root, 'no-such-directory', 'INVALID_CONFIG')).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/no-such-directory, which is not a directory/) }));
    expect(() => checkCwd('electron({ cwd })', root, 'engine.test.ts', 'INVALID_CONFIG')).toThrow(/not a directory/);
  });
});

describe('checkLaunchOptions', () => {
  const root = import.meta.dirname;

  it('gives a test\'s launch its arguments, variables, and directory, with nothing by default', () => {
    expect(checkLaunchOptions(undefined, root)).toEqual({ args: [], env: {} });
    expect(checkLaunchOptions({ launchArguments: ['--flag'], env: { A: '1' }, cwd: '.', timeout: 1000 }, root)).toEqual({ args: ['--flag'], env: { A: '1' }, cwd: '.' });
  });

  it('refuses what the config refuses, as the test\'s own mistake', () => {
    const refused = (options: unknown, message: RegExp): void =>
      expect(() => checkLaunchOptions(options, root)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(message) }));
    refused({ headless: true }, /headless/);
    refused({ args: ['--flag'] }, /args/);
    refused({ launchArguments: '--flag' }, /launchArguments \}\) must be a list of strings/);
    refused({ launchArguments: ['--user-data-dir=/tmp/x'] }, /electron\.launch\(\{ launchArguments \}\) must not set --user-data-dir/);
    refused({ launchArguments: ['--inspect=9229'] }, /--inspect/);
    refused({ env: { A: 1 } }, /string value/);
    refused({ env: { node_options: '--inspect' } }, /node_options: the engine starts the app with its own Node\.js switches/);
    refused({ cwd: '' }, /cwd \}\) must be a path/);
    refused({ cwd: 'no-such-directory' }, /not a directory/);
    refused(null, /takes an object/);
  });

  it('refuses owned switches with one dash, surrounding whitespace, any letter case, or other inspector flags', () => {
    for (const flag of [
      '-user-data-dir=/tmp/x',
      '-user-data-dir',
      ' --user-data-dir=/tmp/x ',
      '\t--user-data-dir=/tmp/x\r\n',
      '\u00a0--user-data-dir=/tmp/x',
      '--USER-DATA-DIR=/tmp/x',
      '-inspect=9229',
      '--INSPECT-BRK',
      '--inspect-brk-node',
      '--inspect-brk-node=0',
      '--inspect-port=9229',
      '--debug-port=9229',
      '--inspect-publish-uid=http',
      '-remote-debugging-port=9222',
      '--REMOTE-DEBUGGING-PIPE',
    ]) {
      expect(() => electron().validate?.({ appPath: '.', launchArguments: [flag] }, {}), flag).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
      expect(() => checkLaunchArguments([flag]), flag).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
      expect(() => checkLaunchOptions({ launchArguments: [flag] }, root), flag).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    }
    expect(() => checkLaunchOptions({ launchArguments: ['--user-data-directory=/tmp/x', '--inspector-theme=dark'] }, root)).not.toThrow();
    // Chromium reads `/` as a switch prefix on Windows only; elsewhere `/...` is a path.
    for (const flag of ['/user-data-dir=C:\\elsewhere', '/remote-debugging-port=9222', '/INSPECT']) {
      expect(ownedArgument(flag, 'win32'), flag).toMatch(/must not set --/);
      expect(ownedArgument(flag, 'linux'), flag).toBeUndefined();
    }
    // Chromium trims U+0085 (NEXT LINE) from an argument on Windows, which `trim()` keeps; elsewhere such an argument is no switch.
    for (const flag of ['\u0085--user-data-dir=C:\\elsewhere', ' \u0085 /INSPECT \u0085\t', '--inspect\u0085']) {
      expect(ownedArgument(flag, 'win32'), JSON.stringify(flag)).toMatch(/must not set --/);
      expect(ownedArgument(flag, 'linux'), JSON.stringify(flag)).toBeUndefined();
    }
    expect(() => checkLaunchOptions({ env: { '': '1' } }, root)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/empty variable name/) }));
    expect(() => checkLaunchOptions({ env: { 'NODE_OPTIONS=--inspect': '1' } }, root)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/variable name containing "="/) }));
  });
});
