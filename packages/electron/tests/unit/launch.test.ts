import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keyChord } from '../../src/actions.ts';
import { Budget } from '../../src/budget.ts';
import { DialogRouter } from '../../src/dialogs.ts';
import { resolveOptions } from '../../src/options.ts';
import { Windows } from '../../src/windows.ts';
import { AppProcess, launchEnv } from '../../src/app-process.ts';
import { endProcessesOn, processArguments } from '../../src/launcher.ts';

// What Windows lists as running, as PowerShell's Win32_Process query prints it, and how PowerShell was started.
const listing = vi.hoisted(() => ({ rows: [] as { ProcessId: number; CommandLine: string }[], options: [] as object[] }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  return {
    ...actual,
    spawn: (file: string, args: string[], options: object) => {
      if (file !== 'powershell.exe') return actual.spawn(file, args, options);
      listing.options.push(options);
      const lister = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
      setImmediate(() => {
        lister.stdout.end(JSON.stringify(listing.rows));
        lister.emit('close', 0, null);
      });
      return lister;
    },
  };
});

it('does not wait for exit when a blocked main process never reported a quit', async () => {
  vi.useFakeTimers();
  try {
    const app = new AppProcess(resolveOptions({}), new Windows(), new DialogRouter());
    const blocked = new Promise<never>(() => undefined);
    const evaluate = vi.fn(() => blocked);
    Object.assign(app, { app: { main: { evaluate }, process: { exited: blocked }, quitting: false } });
    const budget = new Budget({ timeoutMs: 3_000, signal: new AbortController().signal, origin: 'test' }, 'app.open');
    const wait = expect(budget.run(() => app.waitForPendingExit(budget))).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(3_000);
    await wait;
    expect(evaluate).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('waits for exit when the quit is reported while the probe goes unanswered', async () => {
  vi.useFakeTimers();
  try {
    const app = new AppProcess(resolveOptions({}), new Windows(), new DialogRouter());
    const busy = new Promise<never>(() => undefined);
    const exited = new Promise<void>((resolve) => setTimeout(resolve, 2_000));
    const running = { main: { evaluate: () => busy }, process: { exited }, quitting: false };
    Object.assign(app, { app: running });
    const budget = new Budget({ timeoutMs: 5_000, signal: new AbortController().signal, origin: 'test' }, 'app.open');
    const finished = vi.fn();
    const wait = budget.run(() => app.waitForPendingExit(budget)).then(finished);
    await vi.advanceTimersByTimeAsync(100);
    running.quitting = true;
    await vi.advanceTimersByTimeAsync(1_899);
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await wait;
    expect(finished).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('waits for a main process that reported its quit and is then too busy to answer, until it exits', async () => {
  vi.useFakeTimers();
  try {
    const app = new AppProcess(resolveOptions({}), new Windows(), new DialogRouter());
    const busy = new Promise<never>(() => undefined);
    const exited = new Promise<void>((resolve) => setTimeout(resolve, 2_000));
    Object.assign(app, { app: { main: { evaluate: () => busy }, process: { exited }, quitting: true } });
    const budget = new Budget({ timeoutMs: 5_000, signal: new AbortController().signal, origin: 'test' }, 'app.open');
    const finished = vi.fn();
    const wait = budget.run(() => app.waitForPendingExit(budget)).then(finished);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await wait;
    expect(finished).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('waits for process exit when the inspector disconnects before the first quit probe', async () => {
  vi.useFakeTimers();
  try {
    const app = new AppProcess(resolveOptions({}), new Windows(), new DialogRouter());
    const exited = new Promise<void>((resolve) => setTimeout(resolve, 50));
    const evaluate = vi.fn().mockRejectedValue(new Error('connection closed'));
    Object.assign(app, { app: { main: { evaluate }, process: { exited } } });
    const budget = new Budget({ timeoutMs: 3_000, signal: new AbortController().signal, origin: 'test' }, 'app.open');
    const finished = vi.fn();
    const wait = budget.run(() => app.waitForPendingExit(budget)).then(finished);
    await vi.advanceTimersByTimeAsync(49);
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await wait;
    expect(finished).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps waiting for a confirmed quit past two seconds, until exit, veto or caller timeout', async () => {
  vi.useFakeTimers();
  try {
    const app = new AppProcess(resolveOptions({}), new Windows(), new DialogRouter());
    let resolveExited!: (value: object) => void;
    const exited = new Promise<object>((resolve) => { resolveExited = resolve; });
    let quitting = true;
    Object.assign(app, { app: { main: { evaluate: async () => quitting }, process: { exited: exited } } });
    const wait = (timeoutMs: number) => {
      const budget = new Budget({ timeoutMs, signal: new AbortController().signal, origin: 'test' }, 'app.open');
      return budget.run(() => app.waitForPendingExit(budget));
    };
    const timedOut = expect(wait(3_000)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(3_000);
    await timedOut;
    const vetoed = wait(5_000);
    await vi.advanceTimersByTimeAsync(200);
    quitting = false;
    await vi.advanceTimersByTimeAsync(100);
    await vetoed;
    quitting = true;
    const ending = wait(5_000);
    await vi.advanceTimersByTimeAsync(2_500);
    resolveExited({});
    await ending;
  } finally {
    vi.useRealTimers();
  }
});

describe('launchEnv', () => {
  it('gives the app what a process needs to start and draw, never the rest of the run\'s environment', () => {
    const run = { PATH: '/bin', HOME: '/home/ada', DISPLAY: ':99', LC_ALL: 'C', SystemRoot: 'C:\\Windows', OPENAI_API_KEY: 'sk-secret', AI_GATEWAY_API_KEY: 'secret', GITHUB_TOKEN: 'ghs', MODE: 'run', UNSET: undefined };
    expect(launchEnv(run, [])).toEqual({ PATH: '/bin', HOME: '/home/ada', DISPLAY: ':99', LC_ALL: 'C', SystemRoot: 'C:\\Windows' });
  });

  it('adds the engine\'s env option over it, and never ELECTRON_RUN_AS_NODE or NODE_OPTIONS in any case', () => {
    expect(launchEnv({ PATH: '/bin', ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--inspect' }, [{ PATH: '/app/bin', API_URL: 'http://localhost', electron_run_as_node: '1', Node_Options: '--x' }])).toEqual({ PATH: '/app/bin', API_URL: 'http://localhost' });
  });

  it('lays a test\'s variables over the engine\'s, by name in any case on Windows', () => {
    const layers = [{ TESTBED_MODE: 'engine', KEPT: '1' }, { testbed_mode: 'test' }];
    expect(launchEnv({ Path: 'C:\\bin' }, layers, 'win32')).toEqual({ Path: 'C:\\bin', KEPT: '1', testbed_mode: 'test' });
    expect(launchEnv({ Path: 'C:\\bin' }, [{ PATH: 'C:\\app' }], 'win32')).toEqual({ PATH: 'C:\\app' });
    // Elsewhere the two names are two variables.
    expect(launchEnv({}, layers, 'linux')).toEqual({ TESTBED_MODE: 'engine', KEPT: '1', testbed_mode: 'test' });
    expect(launchEnv({}, [{ MODE: 'engine' }, { MODE: 'test' }], 'linux')).toEqual({ MODE: 'test' });
  });

  it('leaves out empty variable names and variable names holding =', () => {
    expect(launchEnv({ PATH: '/bin', 'LC_ALL=NODE_OPTIONS': '1' }, [{ '': '1', 'NODE_OPTIONS=--inspect': '1', 'A=B': '2', KEPT: 'yes' }])).toEqual({ PATH: '/bin', KEPT: 'yes' });
  });
});

describe('endProcessesOn', () => {
  const platform = process.platform;
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
    vi.restoreAllMocks();
  });

  it('on Windows, ends only the processes naming the user-data directory, and waits until they exited', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const parent = mkdtempSync(path.join(tmpdir(), 'e2e-electron-leftovers-'));
    const directory = path.join(parent, 'e2e-electron-AbC123');
    mkdirSync(directory);
    // The engine names the directory as the temp directory gives it; Chromium hands its helpers the resolved path.
    const resolved = realpathSync.native(directory);
    listing.rows = [
      { ProcessId: 101, CommandLine: `"electron.exe" --type=gpu-process --user-data-dir="${resolved}" --gpu-preferences=AAAA` },
      { ProcessId: 102, CommandLine: `"electron.exe" --type=crashpad-handler "--database=${directory}${path.sep}Crashpad" --annotation=plat=Win64` },
      { ProcessId: 103, CommandLine: `"electron.exe" --type=renderer --user-data-dir=${directory.toUpperCase()} --lang=en-US` },
      // Another worker's app, a sibling directory whose name only starts the same, and a program that opened a file in it.
      { ProcessId: 201, CommandLine: `"electron.exe" --type=gpu-process --user-data-dir="${path.join(parent, 'e2e-electron-XyZ789')}"` },
      { ProcessId: 202, CommandLine: `"electron.exe" "--user-data-dir=${directory} backup"` },
      { ProcessId: 203, CommandLine: `"electron.exe" "${path.join(directory, 'Local State')}"` },
    ];
    const ended = new Set<number>();
    const killed: number[] = [];
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0) {
        if (ended.has(pid)) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
        return true;
      }
      killed.push(pid);
      // Windows lets go of a killed process's files a moment after the kill.
      setTimeout(() => ended.add(pid), 150);
      return true;
    });
    try {
      await endProcessesOn(directory, String.raw`C:\Program Files\O'Brien\O'Brien.exe`, 5_000);
      expect(killed.toSorted()).toEqual([101, 102, 103]);
      expect([...ended].toSorted()).toEqual([101, 102, 103]);
      expect(listing.options).toMatchObject([{
        env: { E2E_EXE_NAME: "O\\'Brien.exe", E2E_USER_DATA_NAME: 'e2e-electron-AbC123' },
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      }]);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe('processArguments', () => {
  it('opens the main process\'s inspector and the DevTools pipe, and no port, before the caller\'s arguments', () => {
    const drawing = ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'];
    expect(processArguments(['/app'], 'win32')).toEqual(['--inspect=0', '--remote-debugging-pipe', '--force-color-profile=srgb', ...drawing, '--disable-features=CalculateNativeWinOcclusion', '/app']);
    expect(processArguments(['--force-color-profile=display-p3-d65', '--disable-features=Other'], 'win32')).toEqual(['--inspect=0', '--remote-debugging-pipe', ...drawing, '--force-color-profile=display-p3-d65', '--disable-features=Other']);
  });

  it('treats switches after -- as positional arguments', () => {
    const args = processArguments(['/app', '--', '--no-sandbox'], 'linux');
    expect(args.slice(0, args.indexOf('--'))).toContain('--no-sandbox');
    expect(args.slice(-3)).toEqual(['/app', '--', '--no-sandbox']);
  });

  it('turns Chromium\'s sandbox off on Linux, once', () => {
    expect(processArguments([], 'linux')).toContain('--no-sandbox');
    expect(processArguments(['--no-sandbox'], 'linux').filter((argument) => argument === '--no-sandbox')).toHaveLength(1);
    expect(processArguments([], 'win32')).not.toContain('--no-sandbox');
  });

  it('keeps macOS from asking to reopen the windows of an app that quit uncleanly, after the app\'s path and arguments', () => {
    expect(processArguments(['/app', '--greeting=hi'], 'darwin').slice(-4)).toEqual(['/app', '--greeting=hi', '-ApplePersistenceIgnoreState', 'YES']);
    expect(processArguments(['/app'], 'linux')).not.toContain('-ApplePersistenceIgnoreState');
  });
});

describe('keyChord', () => {
  it('splits a key of the contract grammar into the key and the modifiers held with it', () => {
    expect(keyChord('Enter')).toEqual({ key: 'Enter', modifiers: [] });
    expect(keyChord('Space')).toEqual({ key: 'Space', modifiers: [] });
    expect(keyChord('Shift+Space')).toEqual({ key: 'Space', modifiers: ['Shift'] });
    expect(keyChord('ControlOrMeta+A')).toEqual({ key: 'A', modifiers: ['ControlOrMeta'] });
    expect(keyChord('Shift++')).toEqual({ key: '+', modifiers: ['Shift'] });
  });

  it('refuses a key the keyboard has none for', () => {
    expect(() => keyChord('é')).toThrow(/cannot press/);
    expect(() => keyChord('Not+A+Key+At+All')).toThrow(/not a key of the contract grammar/);
  });
});
