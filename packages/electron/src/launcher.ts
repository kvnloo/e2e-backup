/**
 * Starts the Electron binary and holds its process: the DevTools pipe to its
 * windows, the address of its main process's inspector once it prints one,
 * what it wrote to stderr, and the kill that takes its whole process tree.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { Deadline, sleep } from '@e2e-dev/core/engine';
import { Connection, pipeTransport } from './cdp/connection.ts';

/** How many of the app's last stderr lines a failed launch can quote. */
const STDERR_LINES = 50;

/** How long Windows' taskkill gets to end the process tree before the process alone is killed. */
const TASKKILL_MS = 5_000;

/** How long a process that exited gets to hand over the rest of its stderr. */
const STDERR_DRAIN_MS = 500;

/** How often a leftover process that was killed is checked for having exited. */
const LEFTOVER_POLL_MS = 50;

/** How much of what PowerShell printed a failed listing quotes. */
const LISTER_OUTPUT_CHARS = 500;

/**
 * Lists the processes whose command line holds `E2E_USER_DATA_NAME`, any case, as JSON. The name comes in the
 * environment, never in the script's text. The output is UTF-8 with no byte-order mark, so a path outside the console's
 * code page reads as it is. WMI is queried through .NET for the two fields only: Get-CimInstance first loads its module
 * and fetches every field of every process, which can take longer than the whole budget on a loaded Windows runner.
 */
const LIST_LEFTOVERS = [
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false',
  '$name = $env:E2E_USER_DATA_NAME',
  "$query = [wmisearcher]'SELECT ProcessId, CommandLine FROM Win32_Process WHERE CommandLine IS NOT NULL'",
  '$found = @($query.Get() | Where-Object { $_.CommandLine.IndexOf($name, [StringComparison]::OrdinalIgnoreCase) -ge 0 } | Select-Object ProcessId, CommandLine)',
  'ConvertTo-Json -Compress -InputObject $found',
].join('; ');

const INSPECTOR_LISTENING = /^Debugger listening on (ws:\/\/\S+)/;
/** What the Node inspector prints about itself, which is not the app's output. */
const INSPECTOR_NOISE = /^(Debugger listening on |For help, see: https:\/\/nodejs\.org\/|Debugger attached\.|Waiting for the debugger to disconnect)/;
/** Printed when the process is done and only the inspector's client keeps it alive. */
const INSPECTOR_WAITING = /Waiting for the debugger to disconnect/;

export interface LaunchCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

/** How the app's process ended. */
export interface ProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

/** The command line an app starts with: the engine's switches, the caller's own (the app path first), then the engine's for the OS. */
export function processArguments(args: readonly string[], platform: NodeJS.Platform = process.platform): string[] {
  const separator = args.indexOf('--');
  return [
    ...engineArguments(separator === -1 ? args : args.slice(0, separator), platform),
    ...args,
    // macOS asks, in a modal alert before the app is ready, whether to reopen the windows of an app that quit uncleanly,
    // as the engine's kills leave it: the launch would wait out its timeout. After the app's own arguments, since Electron
    // takes the first one that is no switch as the app's path. Two arguments, both left in the app's argv, the YES no switch: macOS
    // reads no one-argument form (`-ApplePersistenceIgnoreState=YES` sets nothing on Electron 45).
    ...(platform === 'darwin' ? ['-ApplePersistenceIgnoreState', 'YES'] : []),
  ];
}

/** The switches the engine starts every app with, before the caller's own. */
function engineArguments(args: readonly string[], platform: NodeJS.Platform): string[] {
  return [
    // The main process's inspector, on a port of its own choosing, for app.evaluate.
    '--inspect=0',
    // The windows' DevTools protocol on a pipe: no port, so no other process can connect.
    '--remote-debugging-pipe',
    // Captures in sRGB whatever the display: a wide-gamut screen would otherwise give other pixels for the same page.
    ...(args.some((argument) => argument.startsWith('--force-color-profile')) ? [] : ['--force-color-profile=srgb']),
    // A window another one covers, or the app keeps hidden, still draws and runs its timers: Chromium would
    // otherwise stop both, and a capture of such a window never returns. Parallel workers cover each other's windows.
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    ...(args.some((argument) => argument.startsWith('--disable-features')) ? [] : ['--disable-features=CalculateNativeWinOcclusion']),
    // Chromium's sandbox needs a setuid helper or user namespaces, which a CI container rarely has.
    ...(platform === 'linux' && !args.includes('--no-sandbox') ? ['--no-sandbox'] : []),
  ];
}

const running = new Set<ElectronProcess>();
let exitHookInstalled = false;

/** An app the runner leaves behind when it exits would keep its windows open: every one still running is killed. */
function killAtExit(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const launched of running) launched.killNow();
  });
}

export class ElectronProcess {
  /** The DevTools protocol of the app's browser process, over the pipe. */
  readonly browser: Connection;
  /** Resolves when the process ends, however it does; a binary that cannot be started ends at once. */
  readonly exited: Promise<ProcessExit>;
  /** The address of the main process's inspector, once it printed one; never settles for an app that opens none. */
  readonly inspector: Promise<string>;
  /** Why the binary could not be started at all. */
  spawnError: Error | undefined;
  /** Whether the main process printed its inspector's address. */
  inspectorSeen = false;
  private exit: ProcessExit | undefined;
  private readonly stderr: string[] = [];
  private readonly child: ChildProcess;
  private readonly waitingHandlers: (() => void)[] = [];

  /** The id of the process the binary started, the app's main process; undefined for a binary that could not be started. */
  get pid(): number | undefined {
    return this.child.pid;
  }

  constructor(command: LaunchCommand) {
    killAtExit();
    this.child = spawn(command.executable, processArguments(command.args), {
      cwd: command.cwd,
      env: command.env,
      // fd 3 carries the engine's commands and fd 4 the browser's answers. stdout is not read: an unread pipe would stall the app.
      stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
      // A process group of its own, so the kill reaches every helper process Chromium starts.
      detached: process.platform !== 'win32',
    });
    running.add(this);
    this.browser = new Connection(pipeTransport(this.child.stdio[3] as Writable, this.child.stdio[4] as Readable));
    this.exited = new Promise((resolve) => {
      const done = (exit: ProcessExit): void => {
        if (this.exit !== undefined) return;
        // A helper the app started can outlive it, holding the pipes open: the whole group goes, and the pipes with it.
        // Windows has no group, and taskkill cannot walk the tree of a process that exited: what is left of the app
        // there is ended before its files are deleted (`endProcessesOn`).
        if (process.platform !== 'win32') this.killGroup();
        this.exit = exit;
        running.delete(this);
        this.browser.close();
        // What the app wrote last is still on its way: its stderr is read to the end, which the killed group cannot hold off.
        const { stderr } = this.child;
        const finish = (): void => {
          stderr?.destroy();
          resolve(exit);
        };
        if (stderr === null || stderr.readableEnded || stderr.destroyed) return finish();
        stderr.once('close', finish);
        setTimeout(finish, STDERR_DRAIN_MS).unref();
      };
      this.child.once('exit', (code, signal) => done({ code, signal }));
      this.child.once('error', (error) => {
        this.spawnError = error;
        done({ code: null, signal: null });
      });
    });
    this.inspector = new Promise((resolve) => {
      let partial = '';
      this.child.stderr?.setEncoding('utf8');
      const read = (chunk: string, last: boolean): void => {
        const lines = (partial + chunk).split('\n');
        partial = last ? '' : (lines.pop() ?? '');
        for (const line of lines) {
          const address = INSPECTOR_LISTENING.exec(line)?.[1];
          if (address !== undefined) {
            this.inspectorSeen = true;
            resolve(address);
          }
          if (INSPECTOR_WAITING.test(line)) for (const handler of this.waitingHandlers) handler();
          if (line.trim() === '' || INSPECTOR_NOISE.test(line)) continue;
          this.stderr.push(line.trim());
          if (this.stderr.length > STDERR_LINES) this.stderr.shift();
        }
      };
      this.child.stderr?.on('data', (chunk: string) => read(chunk, false));
      // A last line with no newline after it is a line all the same.
      this.child.stderr?.once('end', () => read('', true));
    });
  }

  /** How the process ended, or undefined while it runs. */
  get ended(): ProcessExit | undefined {
    return this.exit;
  }

  /** The last lines the app wrote to stderr, each once, in order. */
  stderrTail(count: number): string[] {
    return [...new Set(this.stderr)].slice(-count);
  }

  /** Runs `handler` when the process is done and waits only for the inspector's client to let go. */
  onWaitingForInspector(handler: () => void): void {
    this.waitingHandlers.push(handler);
  }

  /** Kills the process and every process it started, without waiting for them. */
  killNow(): void {
    if (this.exit === undefined) this.killGroup();
  }

  private killGroup(): void {
    const { pid } = this.child;
    if (pid === undefined) return;
    try {
      if (process.platform === 'win32') {
        const { status, error } = spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: TASKKILL_MS });
        if (error !== undefined || status !== 0) throw error ?? new Error(`taskkill exited with ${status}`);
      } else {
        process.kill(-pid, 'SIGKILL');
      }
    } catch {
      // The group is gone already, or was never the process's own: the process itself is still killed.
      if (this.exit === undefined) this.child.kill('SIGKILL');
    }
  }
}

/**
 * Ends the processes still running on `userDataDir` and waits, up to `withinMs`, until they exited, so its files can be
 * deleted. On Windows the helpers an app starts (GPU, network service, crash handler) can outlive it and hold files
 * in the directory, and taskkill cannot reach them through an app that exited. Only a process that Chromium started on
 * the directory is ended: one passed it as `--user-data-dir`, as the app and every helper are, or a crash database in
 * it as `--database`. Another program that merely names a path in it is left alone. Fails, saying why, when the
 * processes cannot be listed. Elsewhere this does nothing: the app's kill takes its whole process group.
 */
export async function endProcessesOn(userDataDir: string, withinMs: number): Promise<void> {
  if (process.platform !== 'win32') return;
  const deadline = new Deadline(withinMs);
  // Chromium names the directory by its long path, the engine by the one the temp directory has, which can be 8.3.
  const directories = new Set([userDataDir, realPath(userDataDir)].map(comparable));
  const listed = await listProcesses(path.win32.basename(userDataDir), deadline.remaining());
  const left = listed.filter(({ ProcessId, CommandLine }) => ProcessId !== process.pid && startedOn(commandLineArguments(CommandLine), directories)).map(({ ProcessId }) => ProcessId);
  for (const pid of left) {
    try {
      process.kill(pid);
    } catch {
      // It exited after the listing.
    }
  }
  while (left.some(isRunning) && !deadline.expired()) await sleep(Math.min(LEFTOVER_POLL_MS, deadline.remaining()));
}

/** A Windows process as `LIST_LEFTOVERS` lists it. */
interface ListedProcess {
  readonly ProcessId: number;
  readonly CommandLine: string;
}

/** The processes whose command line holds `name`; fails, saying why, when they cannot be listed within `withinMs`. */
async function listProcesses(name: string, withinMs: number): Promise<ListedProcess[]> {
  const failed = (why: string): Error => new Error(`cannot list the processes still running on ${name}: ${why}`);
  const output = await new Promise<string>((resolve, reject) => {
    // Windows PowerShell reads its input to the end before it exits, even after its command, and ending a pipe does
    // not always reach it: its stdin is the null device from the start.
    const lister = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-Command', LIST_LEFTOVERS], { env: { ...process.env, E2E_USER_DATA_NAME: name }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    lister.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    lister.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    const printed = (chunks: Buffer[]): string => Buffer.concat(chunks).toString('utf8').trim().slice(0, LISTER_OUTPUT_CHARS);
    const timer = setTimeout(() => {
      lister.kill();
      const said = printed(stderr) || printed(stdout);
      reject(failed(`PowerShell gave no answer within ${withinMs}ms${said === '' ? '' : `, having printed ${JSON.stringify(said)}`}`));
    }, Math.max(1, withinMs));
    lister.once('error', (error) => {
      clearTimeout(timer);
      reject(failed(error.message));
    });
    lister.once('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(stdout).toString('utf8'));
      else reject(failed(printed(stderr) || `PowerShell exited with ${code ?? signal}`));
    });
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw failed(`PowerShell printed no JSON: ${JSON.stringify(output.slice(0, 200))}`);
  }
  const rows: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  return rows.filter((row): row is ListedProcess => typeof row === 'object' && row !== null && typeof (row as ListedProcess).ProcessId === 'number' && typeof (row as ListedProcess).CommandLine === 'string');
}

/** Whether Chromium started a process with `args` on one of `directories`: its user data in one, or its crash database. */
function startedOn(args: readonly string[], directories: ReadonlySet<string>): boolean {
  return args.some((argument) => {
    const equals = argument.indexOf('=');
    if (equals === -1) return false;
    const flag = argument.slice(0, equals);
    const value = comparable(argument.slice(equals + 1));
    if (flag === '--user-data-dir') return directories.has(value);
    if (flag === '--database') return [...directories].some((directory) => value.startsWith(`${directory}\\`));
    return false;
  });
}

/**
 * A Windows command line split into its arguments as a program's C runtime splits it: whitespace outside quotes
 * separates them, quotes group and are dropped, and backslashes are literal except before a quote.
 */
function commandLineArguments(line: string): string[] {
  const args: string[] = [];
  let current = '';
  let started = false;
  let quoted = false;
  for (let at = 0; at < line.length; at++) {
    const char = line[at];
    if (char === '\\') {
      let count = 0;
      while (line[at + count] === '\\') count++;
      if (line[at + count] === '"') {
        current += '\\'.repeat(Math.floor(count / 2));
        at += count;
        if (count % 2 === 1) current += '"';
        else quoted = !quoted;
      } else {
        current += '\\'.repeat(count);
        at += count - 1;
      }
      started = true;
    } else if (char === '"') {
      quoted = !quoted;
      started = true;
    } else if ((char === ' ' || char === '\t') && !quoted) {
      if (started) args.push(current);
      current = '';
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (started) args.push(current);
  return args;
}

/** A Windows path as one compares it: any case, backslashes only, no trailing one. */
function comparable(text: string): string {
  return text.toLowerCase().replaceAll('/', '\\').replace(/\\+$/, '');
}

/** `directory` with every link and short (8.3) name resolved, or as it is when it cannot be. */
function realPath(directory: string): string {
  try {
    return realpathSync.native(directory);
  } catch {
    return directory;
  }
}

/** Whether a process is still running: one that exists but is not ours to signal still is. */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
