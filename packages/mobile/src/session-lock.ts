/**
 * Live-owner locks on local devices. A lock is keyed by the physical device
 * a session drives (its id, or the name it was configured by when the daemon
 * named no id), never by the session's name: two sessions on one device, such
 * as `mobile({ session })`'s `<session>` and `<session>-1`, are one claim.
 * The lock is what keeps two runs at once, or a `launch(mobile())` nested
 * inside a test, from both driving a device.
 *
 * One file per device under the OS temp directory holds the owner's pid, the
 * time its process started, and a token: an owner is live while that process
 * is (a pid the OS reused for a process started at another time is not it)
 * and, for a process that holds several, while it still holds that token. A
 * lock whose owner is gone is stale and taken over.
 *
 * A lock written by another thread of this process (a `worker_threads`
 * worker, whose held tokens this thread cannot see) is live while that
 * thread is: a worker that claims listens on a unix socket in the lock
 * directory, which Node removes when the thread ends however it ends
 * (`worker.terminate()` included, where no exit listener runs). Where there
 * is no such socket (Windows, a path too long for one), the claim is live
 * while this process is.
 *
 * Every claim reads and writes the lock inside a short critical section
 * guarded by an exclusively created guard file, so two processes that find
 * the same stale lock never both take it. The section is synchronous; a
 * guard left by a process killed inside it is stepped past, never removed
 * (see `acquireGuard`). An owner's start time is read before the guard is
 * taken, so the section never waits on `ps`.
 *
 * The directory is this user's alone (mode 0700, checked on POSIX), so
 * another user of a shared temp directory cannot plant or read a lock.
 *
 * The run's `prepare` claims each device it hands a worker and passes the
 * token along in the worker's data, so the worker that drives it, in another
 * process or this one, holds the same claim rather than a second one.
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import path from 'node:path';
import { isMainThread, threadId } from 'node:worker_threads';
import { EngineError } from '@e2e-dev/core/engine';

/** Who wrote a lock or guard file. */
interface OwnerIdentity {
  readonly pid: number;
  /** When the owning process started (see `processStartedAt`); absent where that cannot be told. */
  readonly startedAt?: string;
  /** The writer's `worker_threads` id; absent in a lock an older version wrote, read as the reader's own thread. */
  readonly thread?: number;
}

/** What a lock file holds. */
interface LockRecord extends OwnerIdentity {
  readonly token: string;
  /** The writing worker thread's socket (see `threadBeacon`), there while that thread is. */
  readonly beacon?: string;
}

/** A live owner of a device other than the caller's claim. */
export interface DeviceOwner {
  readonly pid: number;
  /** The lock file, for an error message to name. */
  readonly lockFile: string;
}

/**
 * A section takes microseconds: a guard older than this whose owner cannot be
 * told apart from a pid's new process is read as left by one killed inside it.
 */
const STALE_GUARD_MS = 2_000;
/** How long a claim waits for another process's critical section before it gives up; past `STALE_GUARD_MS`, so a waiter reaches the reuse check. */
const GUARD_WAIT_MS = 5_000;
/** How many guards left by killed processes a device's lock may collect before a claim asks for them to be removed. */
const GUARD_GENERATIONS = 16;

/**
 * The tokens this process holds, shared by every copy of this package loaded
 * in it: a nested `launch()` may load another one, and must still see the
 * outer run's claims as live.
 */
const HELD: Set<string> = ((globalThis as Record<symbol, unknown>)[Symbol.for('e2e.mobile.sessionLocks')] ??= new Set<string>()) as Set<string>;

/** The longest unix socket path every POSIX platform binds (macOS allows 104 bytes with the terminator). */
const MAX_SOCKET_PATH = 100;

/**
 * This worker thread's beacon: a unix socket in the lock directory, bound
 * synchronously on its first claim and unreferenced, so it never keeps the
 * thread alive. Node unlinks it when the thread's handles close, which every
 * way a thread ends does. Undefined on the main thread (its claims live with
 * the process), on Windows, and where the socket cannot be bound. Shared by
 * every copy of this package loaded in the thread, which would otherwise
 * collide on its path.
 */
function threadBeacon(): string | undefined {
  if (isMainThread || process.platform === 'win32') return undefined;
  const shared = globalThis as Record<symbol, unknown>;
  const key = Symbol.for('e2e.mobile.threadBeacon');
  if (!(key in shared)) shared[key] = bindBeacon();
  return shared[key] as string | undefined;
}

function bindBeacon(): string | undefined {
  // Unique among live threads: thread ids are never reused within a process, and no other live process has this pid.
  const name = `thread-${process.pid}-${threadId}.sock`;
  const fits = (directory: string) => Buffer.byteLength(path.join(directory, name)) <= MAX_SOCKET_PATH;
  // A temp directory too deep for a socket path (a per-run TMPDIR) falls back to /tmp, which every POSIX system has.
  const directory = [lockDirectory(), path.join('/tmp', `e2e-mobile-threads-${process.getuid?.() ?? 0}`)].find(fits);
  if (directory === undefined) return undefined;
  ensurePrivateDirectory(directory, 'device lock');
  const file = path.join(directory, name);
  // Left by a killed earlier process this pid belonged to.
  rmSync(file, { force: true });
  const server = createServer();
  server.on('error', () => {});
  // `exclusive` binds in this process even in a cluster worker, so the socket exists once `listen` returns.
  server.listen({ path: file, exclusive: true });
  server.unref();
  return existsSync(file) ? file : undefined;
}

/** A fresh token for one claim. */
export function lockToken(): string {
  return randomUUID();
}

function lockDirectory(): string {
  const uid = typeof process.getuid === 'function' ? `-${process.getuid()}` : '';
  return path.join(tmpdir(), `e2e-mobile-devices${uid}`);
}

/** Creates the lock directory, and on POSIX refuses one another user owns or that is not a plain directory. */
function ensureLockDirectory(): void {
  ensurePrivateDirectory(lockDirectory(), 'device lock');
}

function ensurePrivateDirectory(directory: string, what: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const stats = lstatSync(directory);
  if (!stats.isDirectory() || stats.uid !== uid) {
    throw new EngineError('ENGINE_FAILURE', `the ${what} directory ${directory} is not a directory this user owns: remove it`, { retryable: false });
  }
  if ((stats.mode & 0o077) !== 0) chmodSync(directory, 0o700);
}

/** The lock file of a device: its key made filename-safe, with a digest so two keys never share one. */
export function lockFile(device: string): string {
  const safe = device.replaceAll(/[^A-Za-z0-9._-]/g, '_').slice(0, 96);
  const digest = createHash('sha256').update(device).digest('hex').slice(0, 8);
  return path.join(lockDirectory(), `${safe}-${digest}.lock`);
}

function readRecord(file: string): LockRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const { pid, startedAt, thread, token, beacon } = parsed as Record<string, unknown>;
    if (typeof pid !== 'number' || typeof token !== 'string') return undefined;
    return {
      pid,
      token,
      ...(typeof startedAt === 'string' ? { startedAt } : {}),
      ...(typeof thread === 'number' ? { thread } : {}),
      ...(typeof beacon === 'string' ? { beacon } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * When a process started, in a form two readers spell alike, or undefined
 * where it cannot be told (Windows, a gone pid). On Linux it is the start
 * tick since boot from `/proc/<pid>/stat` (field 22) under the boot's id, so
 * a wall-clock step (NTP) never makes a live owner read as reused; elsewhere
 * it is what `ps` prints.
 */
function processStartedAt(pid: number): string | undefined {
  if (process.platform === 'win32') return undefined;
  if (process.platform === 'linux') return procStartedAt(pid);
  try {
    const started = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
      // One locale and zone for every process, so two owners print one start time the same way.
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    }).trim();
    return started === '' ? undefined : started;
  } catch {
    return undefined;
  }
}

/** The `/proc` start time scheme's prefix; a record in another scheme (an older `ps` value) cannot be compared to it. */
const PROC_SCHEME = 'proc:';

function procStartedAt(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The command name (field 2) may hold spaces and parentheses; fields after its last `)` start at field 3.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ticks = fields[22 - 3];
    if (ticks === undefined || !/^\d+$/.test(ticks)) return undefined;
    return `${PROC_SCHEME}${bootId()}:${ticks}`;
  } catch {
    return undefined;
  }
}

let ownBootId: string | undefined;

function bootId(): string {
  if (ownBootId === undefined) {
    try {
      ownBootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    } catch {
      ownBootId = '';
    }
  }
  return ownBootId;
}

/** Whether two start times are in one scheme, so comparing them says anything. */
function comparable(a: string, b: string): boolean {
  return a.startsWith(PROC_SCHEME) === b.startsWith(PROC_SCHEME);
}

let ownStartedAt: string | null | undefined;

/** This process's start time, read once. */
function selfStartedAt(): string | undefined {
  if (ownStartedAt === undefined) ownStartedAt = processStartedAt(process.pid) ?? null;
  return ownStartedAt ?? undefined;
}

/** Whether a process is running; one this user may not signal still is. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The start time of a lock's owner, read before the guard is taken: `ps` may
 * take seconds, and the critical section must stay microseconds long so
 * claims never queue behind it.
 */
interface OwnerProbe {
  readonly pid: number;
  readonly startedAt: string | undefined;
}

function probeOwner(record: LockRecord | undefined): OwnerProbe | undefined {
  if (record === undefined || record.pid === process.pid || record.startedAt === undefined) return undefined;
  return { pid: record.pid, startedAt: processStartedAt(record.pid) };
}

/**
 * Whether a lock's owner is live, or `undefined` when telling needs a start
 * time `probe` did not read (the lock changed owner since), so the caller
 * probes again outside the guard.
 */
function isLive(record: LockRecord, probe: OwnerProbe | undefined): boolean | undefined {
  if (record.pid === process.pid) {
    // A pid this process reuses from one that held the lock before it.
    if (record.startedAt !== undefined && record.startedAt !== selfStartedAt()) return false;
    if ((record.thread ?? threadId) === threadId) return HELD.has(record.token);
    // Another thread's held tokens are out of reach: its claim lives as long as its beacon, or this process.
    return record.beacon === undefined || existsSync(record.beacon);
  }
  if (!processAlive(record.pid)) return false;
  if (record.startedAt === undefined) return true;
  if (probe?.pid !== record.pid) return undefined;
  const { startedAt } = probe;
  // A pid running a process started at another time was reused: the owner is gone.
  return startedAt === undefined || !comparable(startedAt, record.startedAt) || startedAt === record.startedAt;
}

/** What a section returns when the lock changed owner after its probe. */
const RETRY: unique symbol = Symbol('retry');

/** How many times a claim probes a lock whose owner keeps changing before it gives up. */
const PROBE_ATTEMPTS = 5;

/**
 * Runs `decide` under the device's guard with its owner probed beforehand,
 * probing again while the lock changed owner between the two.
 */
function probedSection<T>(file: string, decide: (probe: OwnerProbe | undefined) => T | typeof RETRY): T {
  for (let attempt = 0; attempt < PROBE_ATTEMPTS; attempt += 1) {
    const probe = probeOwner(readRecord(file));
    const result = guarded(file, () => decide(probe));
    if (result !== RETRY) return result;
  }
  throw new EngineError('ENGINE_FAILURE', `the device lock ${file} changed owner ${PROBE_ATTEMPTS} times while it was read`, { retryable: false });
}

/** Synchronous sleep for the guard's retry loop: the critical section it waits on never awaits. */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** What a guard file holds: who is inside the section, and the nonce its release checks. */
interface GuardRecord extends OwnerIdentity {
  readonly nonce: string;
}

function guardFile(file: string, generation: number): string {
  return `${file}.guard.${generation}`;
}

function readGuard(guard: string): GuardRecord | 'absent' | 'unreadable' {
  let text: string;
  try {
    text = readFileSync(guard, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null) return 'unreadable';
    const { pid, startedAt, thread, nonce } = parsed as Record<string, unknown>;
    if (typeof pid !== 'number' || typeof nonce !== 'string') return 'unreadable';
    return {
      pid,
      nonce,
      ...(typeof startedAt === 'string' ? { startedAt } : {}),
      ...(typeof thread === 'number' ? { thread } : {}),
    };
  } catch {
    return 'unreadable';
  }
}

/** How long a guard file has existed, or 0 once it is gone. */
function guardAge(guard: string): number {
  try {
    return Date.now() - statSync(guard).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Whether the guard at `guard` belongs to an owner that is gone: its process
 * exited, or its pid now runs a process started at another time. A live
 * owner's guard is never gone, however long it holds it. Where the owner
 * cannot be told (an unreadable file, no start time on Windows), a guard
 * older than `STALE_GUARD_MS` is gone: a section takes microseconds.
 */
function guardState(guard: string): 'absent' | 'live' | 'gone' {
  const owner = readGuard(guard);
  if (owner === 'absent') return 'absent';
  const old = guardAge(guard) > STALE_GUARD_MS;
  if (owner === 'unreadable') return old ? 'gone' : 'live';
  if (owner.pid === process.pid) {
    if (owner.startedAt !== selfStartedAt()) return 'gone';
    // This thread is never inside a section while it acquires one; another thread's is live while it is young.
    if ((owner.thread ?? threadId) === threadId) return 'gone';
    return old ? 'gone' : 'live';
  }
  if (!processAlive(owner.pid)) return 'gone';
  if (!old) return 'live';
  if (owner.startedAt === undefined) return 'gone';
  const startedAt = processStartedAt(owner.pid);
  if (startedAt === undefined) return 'gone';
  return comparable(startedAt, owner.startedAt) && startedAt !== owner.startedAt ? 'gone' : 'live';
}

/**
 * Takes the device's guard and returns the file it holds. Guards are
 * generations, `<lock>.guard.0`, `.1`, and on: each is created whole by a
 * hard link (which fails when the name exists) and only its owner ever
 * removes it. A claim takes the lowest generation that is free, waits on a
 * live owner's, and steps past one whose owner is gone, which nobody removes,
 * so no process ever vacates a guard another may hold and two claims never
 * both hold a section.
 */
function acquireGuard(file: string): { readonly guard: string; readonly nonce: string } {
  const startedAt = selfStartedAt();
  const nonce = randomUUID();
  const own: GuardRecord = { pid: process.pid, nonce, thread: threadId, ...(startedAt === undefined ? {} : { startedAt }) };
  const staged = `${file}.guard-${nonce}.tmp`;
  writeFileSync(staged, JSON.stringify(own), { mode: 0o600 });
  try {
    const deadline = Date.now() + GUARD_WAIT_MS;
    for (;;) {
      let generation = 0;
      let busy: string | undefined;
      while (generation < GUARD_GENERATIONS && busy === undefined) {
        const guard = guardFile(file, generation);
        try {
          linkSync(staged, guard);
          return { guard, nonce };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        const state = guardState(guard);
        if (state === 'live') busy = guard;
        else if (state === 'gone') generation += 1;
      }
      if (busy === undefined) {
        throw new EngineError(
          'ENGINE_FAILURE',
          `the device lock ${file} has ${GUARD_GENERATIONS} guards left by processes that exited inside it: remove ${file}.guard.*`,
          { retryable: false },
        );
      }
      if (Date.now() > deadline) {
        throw new EngineError('ENGINE_FAILURE', `the device lock ${file} stayed busy for ${GUARD_WAIT_MS / 1000} s: another process holds ${busy}`, { retryable: false });
      }
      pause(5);
    }
  } finally {
    rmSync(staged, { force: true });
  }
}

/** Removes the guard this section holds; nobody else ever removes it. */
function releaseGuard(guard: string, nonce: string): void {
  try {
    const owner = readGuard(guard);
    if (typeof owner === 'object' && owner.nonce === nonce) unlinkSync(guard);
  } catch {
    // A guard left behind is stepped past once this process is gone.
  }
}

/**
 * Runs `section` with the device's guard held, so no other process reads or
 * writes its lock meanwhile.
 */
function guarded<T>(file: string, section: () => T): T {
  const { guard, nonce } = acquireGuard(file);
  try {
    return section();
  } finally {
    releaseGuard(guard, nonce);
  }
}

/**
 * The live owner of a device other than the claim `token` names, if there is
 * one: its pid and the lock file. `undefined` when the device is free, held
 * under `token`, or its lock is stale.
 */
export function deviceOwner(device: string, token?: string): DeviceOwner | undefined {
  const file = lockFile(device);
  const record = readRecord(file);
  if (record === undefined || record.token === token) return undefined;
  if (isLive(record, probeOwner(record)) !== true) return undefined;
  return { pid: record.pid, lockFile: file };
}

/**
 * Claims a device under `token`, taking over a stale lock. True when the
 * claim is held; false when another live owner holds it. A live lock already
 * under `token` (the run's `prepare` in a parent process took it for this
 * worker) is joined as it is: its owner stays the process that took it.
 * Atomic across processes: the read and the write happen under the device's
 * guard.
 */
export function claimDevice(device: string, token: string): boolean {
  const file = lockFile(device);
  ensureLockDirectory();
  const startedAt = selfStartedAt();
  const beacon = threadBeacon();
  return probedSection(file, (probe) => {
    const record = readRecord(file);
    const live = record === undefined ? false : isLive(record, probe);
    if (live === undefined) return RETRY;
    if (record !== undefined && live) {
      if (record.token !== token) return false;
      HELD.add(token);
      return true;
    }
    const next: LockRecord = {
      pid: process.pid,
      token,
      thread: threadId,
      ...(startedAt === undefined ? {} : { startedAt }),
      ...(beacon === undefined ? {} : { beacon }),
    };
    // Written aside and renamed over: a reader never sees half a record.
    const staged = `${file}.${token}.tmp`;
    writeFileSync(staged, JSON.stringify(next), { mode: 0o600 });
    renameSync(staged, file);
    HELD.add(token);
    return true;
  });
}

/** Releases a claim: removes the lock when `token` still holds it, and forgets the token. Never throws. */
export function releaseDevice(device: string, token: string): void {
  HELD.delete(token);
  const file = lockFile(device);
  try {
    guarded(file, () => {
      if (readRecord(file)?.token === token) unlinkSync(file);
    });
  } catch {
    // A lock that cannot be removed goes stale with its process.
  }
}
