/** Live-owner locks on local devices: one claim per device, taken over once its owner is gone, atomic across processes. */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import { EngineError } from '@e2e-dev/core/engine';
import { claimDevice, deviceOwner, lockFile, lockToken, releaseDevice } from '../../src/session-lock.ts';
import { exitedPid } from '../helpers/engine.ts';

/** A start time no live process has, in the scheme this platform records: `/proc` ticks on Linux, `ps` text elsewhere. */
function staleStartedAt(): string {
  if (process.platform !== 'linux') return 'Thu Jan  1 00:00:00 1970';
  const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  return `proc:${boot}:1`;
}

/** A live process's start time as the lock records it. */
function startedAtOf(pid: number): string {
  if (process.platform === 'linux') {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return `proc:${boot}:${ticks}`;
  }
  return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }).trim();
}

/** Ages a file past the 2 s a guard's owner is trusted without a start-time check. */
function age(file: string): void {
  const old = new Date(Date.now() - 60_000);
  utimesSync(file, old, old);
}

/** A worker thread claiming `device`; it stays up after claiming unless `returns`. */
function claimingThread(device: string, mode: 'claim' | 'claim-and-keep', returns = true) {
  const script = fileURLToPath(new URL('../helpers/claim-device-thread.ts', import.meta.url));
  const shared = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(script, { workerData: { device, mode, stay: !returns, outcome: shared } });
  const outcome = new Promise<string>((resolve, reject) => {
    worker.once('error', reject);
    const poll = (): void => {
      const written = Atomics.load(shared, 0);
      if (written === 0) setTimeout(poll, 5);
      else resolve(written === 1 ? 'claimed' : 'refused');
    };
    poll();
  });
  const ended = new Promise<void>((resolve) => worker.once('exit', () => resolve()));
  return { worker, outcome, ended };
}

describe('device locks', () => {
  it('holds a device for one claim at a time, the same claim included, until it is released', () => {
    const device = `device-${lockToken()}`;
    const first = lockToken();
    const second = lockToken();
    expect(claimDevice(device, first)).toBe(true);
    // The worker resumes the claim its run's prepare took, under the same token.
    expect(claimDevice(device, first)).toBe(true);
    expect(claimDevice(device, second)).toBe(false);
    expect(deviceOwner(device, second)).toEqual({ pid: process.pid, lockFile: lockFile(device) });
    expect(deviceOwner(device, first)).toBeUndefined();

    releaseDevice(device, first);
    expect(deviceOwner(device, second)).toBeUndefined();
    expect(claimDevice(device, second)).toBe(true);
    // A release under a token that no longer holds the lock leaves it alone.
    releaseDevice(device, first);
    expect(deviceOwner(device)?.pid).toBe(process.pid);
    releaseDevice(device, second);
  });

  it('keeps device keys that sanitize alike apart', () => {
    const base = `device-${lockToken()}`;
    const [a, b] = [lockToken(), lockToken()];
    expect(claimDevice(`${base}/x`, a)).toBe(true);
    expect(claimDevice(`${base}:x`, b)).toBe(true);
    releaseDevice(`${base}/x`, a);
    releaseDevice(`${base}:x`, b);
  });

  it('refuses a device another live process holds, and names its lock file', () => {
    const device = `device-${lockToken()}`;
    const token = lockToken();
    expect(claimDevice(device, token)).toBe(true);
    const owner = JSON.parse(readFileSync(lockFile(device), 'utf8')) as { startedAt?: string };
    writeFileSync(lockFile(device), JSON.stringify({ pid: process.ppid, token: 'another-run' }));
    expect(deviceOwner(device)).toEqual({ pid: process.ppid, lockFile: lockFile(device) });
    expect(claimDevice(device, lockToken())).toBe(false);
    releaseDevice(device, token);
    // The release leaves another owner's lock in place.
    expect(deviceOwner(device)?.pid).toBe(process.ppid);
    // The claim records when its process started, beside the pid.
    if (process.platform !== 'win32') expect(owner.startedAt).toEqual(expect.any(String));
  });

  it('takes over a lock whose process exited, or one this process no longer holds', () => {
    const device = `device-${lockToken()}`;
    const token = lockToken();
    expect(claimDevice(device, token)).toBe(true);
    const file = lockFile(device);

    writeFileSync(file, JSON.stringify({ pid: exitedPid(), token: 'crashed-run' }));
    expect(deviceOwner(device)).toBeUndefined();
    const next = lockToken();
    expect(claimDevice(device, next)).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ pid: process.pid, token: next });

    // A lock this process wrote under a token it no longer holds.
    writeFileSync(file, JSON.stringify({ pid: process.pid, token: 'forgotten' }));
    expect(deviceOwner(device)).toBeUndefined();
    const last = lockToken();
    expect(claimDevice(device, last)).toBe(true);
    releaseDevice(device, last);
    releaseDevice(device, next);
  });

  it.skipIf(process.platform === 'win32')('reads a live pid that started at another time than the lock records as reused, and takes the lock over', () => {
    const device = `device-${lockToken()}`;
    expect(claimDevice(device, lockToken())).toBe(true);
    writeFileSync(lockFile(device), JSON.stringify({ pid: process.ppid, startedAt: staleStartedAt(), token: 'reused-pid' }));
    expect(deviceOwner(device)).toBeUndefined();
    const next = lockToken();
    expect(claimDevice(device, next)).toBe(true);
    releaseDevice(device, next);
  });

  it.skipIf(process.platform !== 'linux')('keeps a live Linux owner whose lock records a `ps` start time, which a `/proc` one cannot be compared to', () => {
    const device = `device-${lockToken()}`;
    const token = lockToken();
    expect(claimDevice(device, token)).toBe(true);
    writeFileSync(lockFile(device), JSON.stringify({ pid: process.ppid, startedAt: 'Thu Jan  1 00:00:00 1970', token: 'legacy' }));
    expect(deviceOwner(device)).toEqual({ pid: process.ppid, lockFile: lockFile(device) });
    expect(claimDevice(device, lockToken())).toBe(false);
    rmSync(lockFile(device), { force: true });
  });

  it('reads a lock under this pid from a process that started at another time as gone', () => {
    const device = `device-${lockToken()}`;
    writeFileSync(lockFile(device), JSON.stringify({ pid: process.pid, startedAt: staleStartedAt(), thread: 1, token: 'earlier-process' }));
    expect(deviceOwner(device)).toBeUndefined();
    const next = lockToken();
    expect(claimDevice(device, next)).toBe(true);
    releaseDevice(device, next);
  });

  it('never takes a device a live worker thread of this process holds, nor lets that thread take this one\'s', async () => {
    const device = `device-${lockToken()}`;
    const token = lockToken();
    expect(claimDevice(device, token)).toBe(true);
    // The thread's held tokens are its own: this thread's live claim must still read as live there.
    const refused = claimingThread(device, 'claim');
    expect(await refused.outcome).toBe('refused');
    await refused.ended;
    releaseDevice(device, token);
    // A thread that claims and keeps the device: its lock is live here though this thread never held its token.
    const keeper = claimingThread(device, 'claim-and-keep', false);
    expect(await keeper.outcome).toBe('claimed');
    expect(deviceOwner(device)?.pid).toBe(process.pid);
    expect(claimDevice(device, lockToken())).toBe(false);
    await keeper.worker.terminate();
  });

  it.skipIf(process.platform === 'win32')('takes over a claim a worker thread kept when that thread ends, terminated or not', async () => {
    for (const end of ['terminate', 'return'] as const) {
      const device = `device-${lockToken()}`;
      const keeper = claimingThread(device, 'claim-and-keep', end === 'return');
      expect(await keeper.outcome).toBe('claimed');
      if (end === 'terminate') await keeper.worker.terminate();
      await keeper.ended;
      expect(deviceOwner(device)).toBeUndefined();
      const next = lockToken();
      expect(claimDevice(device, next)).toBe(true);
      releaseDevice(device, next);
    }
  });

  it('takes over a lock file it cannot read', () => {
    const device = `device-${lockToken()}`;
    const token = lockToken();
    expect(claimDevice(device, token)).toBe(true);
    writeFileSync(lockFile(device), 'not json');
    const next = lockToken();
    expect(claimDevice(device, next)).toBe(true);
    releaseDevice(device, next);
    releaseDevice(device, token);
  });

  it('steps past a guard a process killed inside the critical section left behind, without removing it', () => {
    const device = `device-${lockToken()}`;
    const token = lockToken();
    expect(claimDevice(device, token)).toBe(true);
    releaseDevice(device, token);
    const guard = `${lockFile(device)}.guard.0`;
    const left = JSON.stringify({ pid: exitedPid(), nonce: 'killed' });
    writeFileSync(guard, left);
    const next = lockToken();
    expect(claimDevice(device, next)).toBe(true);
    // The next generation's guard was taken and released; the one left behind stays for good.
    expect(readFileSync(guard, 'utf8')).toBe(left);
    expect(existsSync(`${lockFile(device)}.guard.1`)).toBe(false);
    releaseDevice(device, next);
    rmSync(guard);
  });

  it('steps past an aged guard whose pid now runs a process started at another time', () => {
    const device = `device-${lockToken()}`;
    const guard = `${lockFile(device)}.guard.0`;
    expect(claimDevice(device, lockToken())).toBe(true);
    writeFileSync(guard, JSON.stringify({ pid: process.ppid, startedAt: staleStartedAt(), nonce: 'reused' }));
    age(guard);
    const next = lockToken();
    expect(claimDevice(device, next)).toBe(false);
    rmSync(lockFile(device));
    expect(claimDevice(device, next)).toBe(true);
    releaseDevice(device, next);
    rmSync(guard);
  });

  it('steps past an aged guard it cannot read', () => {
    const device = `device-${lockToken()}`;
    const guard = `${lockFile(device)}.guard.0`;
    expect(claimDevice(device, lockToken())).toBe(true);
    rmSync(lockFile(device));
    writeFileSync(guard, 'not json');
    age(guard);
    const next = lockToken();
    expect(claimDevice(device, next)).toBe(true);
    expect(readFileSync(guard, 'utf8')).toBe('not json');
    releaseDevice(device, next);
    rmSync(guard);
  });

  it('lets exactly one of several processes take a stale lock they all race for', async () => {
    const device = `device-${lockToken()}`;
    const token = lockToken();
    expect(claimDevice(device, token)).toBe(true);
    writeFileSync(lockFile(device), JSON.stringify({ pid: exitedPid(), token: 'crashed-run' }));
    const script = fileURLToPath(new URL('../helpers/claim-device.ts', import.meta.url));
    const start = Date.now() + 750;
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        new Promise<string>((resolve, reject) => {
          const child = spawn(process.execPath, [script, device, String(start)], { stdio: ['ignore', 'pipe', 'inherit'] });
          let out = '';
          child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
          child.on('error', reject);
          child.on('exit', () => resolve(out.trim()));
        }),
      ),
    );
    expect(results.filter((result) => result === 'claimed')).toHaveLength(1);
    expect(results.filter((result) => result === 'refused')).toHaveLength(5);
  }, 30_000);

  it('joins a live lock already under its token without taking it from the process that claimed it', () => {
    const device = `device-${lockToken()}`;
    const token = lockToken();
    // The run's prepare, in the parent process, claimed the device for this worker.
    const parent = JSON.stringify({ pid: process.ppid, token });
    writeFileSync(lockFile(device), parent);
    expect(claimDevice(device, token)).toBe(true);
    expect(readFileSync(lockFile(device), 'utf8')).toBe(parent);
    expect(deviceOwner(device, lockToken())?.pid).toBe(process.ppid);
    rmSync(lockFile(device), { force: true });
  });

  it('rewrites a lock under its token whose owner is gone', () => {
    const device = `device-${lockToken()}`;
    const token = lockToken();
    writeFileSync(lockFile(device), JSON.stringify({ pid: exitedPid(), token }));
    expect(claimDevice(device, token)).toBe(true);
    expect(JSON.parse(readFileSync(lockFile(device), 'utf8'))).toMatchObject({ pid: process.pid, token });
    releaseDevice(device, token);
  });

  it.skipIf(process.platform === 'win32')('waits on a live owner\'s guard however old it is, and never removes it', () => {
    const device = `device-${lockToken()}`;
    const guard = `${lockFile(device)}.guard.0`;
    expect(claimDevice(device, lockToken())).toBe(true);
    // The parent process, alive and started when its start time says, holds the section.
    const held = JSON.stringify({ pid: process.ppid, startedAt: startedAtOf(process.ppid), nonce: 'held' });
    writeFileSync(guard, held);
    age(guard);
    const before = statSync(guard).ino;
    try {
      expect(() => claimDevice(device, lockToken())).toThrow(EngineError);
      expect(readFileSync(guard, 'utf8')).toBe(held);
      expect(statSync(guard).ino).toBe(before);
      expect(existsSync(`${lockFile(device)}.guard.1`)).toBe(false);
    } finally {
      rmSync(guard, { force: true });
    }
  }, 15_000);

  it('asks for guards to be removed once a lock has collected too many left behind', () => {
    const device = `device-${lockToken()}`;
    expect(claimDevice(device, lockToken())).toBe(true);
    const dead = exitedPid();
    const guards = Array.from({ length: 16 }, (_, generation) => `${lockFile(device)}.guard.${generation}`);
    for (const guard of guards) writeFileSync(guard, JSON.stringify({ pid: dead, nonce: 'killed' }));
    try {
      expect(() => claimDevice(device, lockToken())).toThrow(/guards left by processes that exited inside it/);
    } finally {
      for (const guard of guards) rmSync(guard, { force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('keeps the lock directory this user\'s alone', () => {
    const device = `device-${lockToken()}`;
    expect(claimDevice(device, lockToken())).toBe(true);
    const directory = statSync(lockFile(device).slice(0, lockFile(device).lastIndexOf('/')));
    expect(directory.mode & 0o777).toBe(0o700);
    expect(directory.uid).toBe(process.getuid?.());
    expect(statSync(lockFile(device)).mode & 0o077).toBe(0);
  });

  it.skipIf(process.platform !== 'linux')('records a Linux owner start time from /proc, which a wall-clock step never changes', () => {
    const device = `device-${lockToken()}`;
    const token = lockToken();
    expect(claimDevice(device, token)).toBe(true);
    const { startedAt } = JSON.parse(readFileSync(lockFile(device), 'utf8')) as { startedAt?: string };
    expect(startedAt).toMatch(/^proc:[^:]*:\d+$/);
    releaseDevice(device, token);
  });
});
