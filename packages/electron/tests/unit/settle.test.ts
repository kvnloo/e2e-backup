import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EngineError, type EngineCall } from '@e2e-dev/core/engine';
import { describe, expect, it, vi } from 'vitest';
import type { Budget } from '../../src/budget.ts';
import type { DialogRouter } from '../../src/dialogs.ts';
import { electron } from '../../src/engine.ts';
import type { ElectronSurface } from '../../src/surface.ts';
import { call, testSurface } from './helpers/surface.ts';

/** A dialog the app opens, as the engine's dialog handler hands it to the router. */
function openDialog(surface: ElectronSurface, message: string): void {
  (Reflect.get(surface, 'dialogs') as DialogRouter).dispatch({ type: 'confirm', message, answer: () => Promise.resolve() });
}

describe('a dialog nothing answered', () => {
  it('goes to onError, once, as the attempt\'s failure, and fails no later call', async () => {
    const errors: unknown[] = [];
    const surface = testSurface({ onError: (error) => errors.push(error) });
    openDialog(surface, 'Sure?');
    await surface.flush(call());
    expect(errors).toEqual([expect.objectContaining({ code: 'INVALID_STATE', message: expect.stringMatching(/^unhandled confirm dialog: Sure\?/) })]);
    // The app is not running: a later call fails for that, not for the dialog.
    await expect(surface.pressKey('Enter', call())).rejects.toMatchObject({ message: expect.stringMatching(/the app is not running/) });
    expect(errors).toHaveLength(1);
  });

  it('fails the next call instead, once, and is then not reported at flush', async () => {
    const errors: unknown[] = [];
    const surface = testSurface({ onError: (error) => errors.push(error) });
    openDialog(surface, 'Sure?');
    await expect(surface.pressKey('Enter', call())).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/^unhandled confirm dialog: Sure\?/) });
    await expect(surface.pressKey('Enter', call())).rejects.toMatchObject({ message: expect.stringMatching(/the app is not running/) });
    await surface.flush(call());
    expect(errors).toEqual([]);
  });

  it('fails electron.evaluate(), as every call on the app does, and lets electron.onDialog() register a handler', async () => {
    const errors: unknown[] = [];
    const surface = testSurface({ onError: (error) => errors.push(error) });
    openDialog(surface, 'Sure?');
    await (Reflect.get(surface, 'dialogs') as DialogRouter).settled();
    // Registering a handler answers the next dialog; it is no call on the app, so the one left unanswered stays for the next call.
    expect(() => surface.onDialog('accept')).not.toThrow();
    await expect(surface.evaluate(() => 1, undefined, call())).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/^unhandled confirm dialog: Sure\?/) });
    await surface.flush(call());
    expect(errors).toEqual([]);
  });

  it('is waited for by flush, which never throws, even when its handler outlasts the call', async () => {
    const errors: unknown[] = [];
    const surface = testSurface({ onError: (error) => errors.push(error) });
    surface.onDialog(() => new Promise<void>(() => undefined));
    openDialog(surface, 'Stuck?');
    await expect(surface.flush(call(50))).resolves.toBeUndefined();
    expect(errors).toEqual([]);
  });

  it('fails app.restart() and app.clearState() when the app being quit left it, not the next app\'s first step', async () => {
    const errors: unknown[] = [];
    const surface = testSurface({ onError: (error) => errors.push(error) });
    for (const relaunch of [() => surface.restart(call()), () => surface.reset(call())]) {
      openDialog(surface, 'old app');
      // The router holds the failure once the dialog is answered.
      await (Reflect.get(surface, 'dialogs') as DialogRouter).settled();
      await expect(relaunch()).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/^unhandled confirm dialog: old app/) });
      await surface.flush(call());
    }
    expect(errors).toEqual([]);
  });

  it('is flushed through the engine\'s flush, which core awaits before the verdict, to the handle\'s own onError', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'e2e-electron-flush-'));
    const binary = path.join(root, process.platform === 'win32' ? 'electron.exe' : 'electron');
    writeFileSync(binary, '', { mode: 0o755 });
    const signal = new AbortController().signal;
    const engine = electron({ executablePath: binary });
    const worker = await engine.start({ app: { declared: {} }, projectRoot: root, headed: false, signal, onNotice: () => undefined });
    try {
      const errors: unknown[] = [];
      const other: unknown[] = [];
      const handle = await worker.open({ signal, onError: (error) => errors.push(error) });
      await worker.open({ signal, onError: (error) => other.push(error) });
      openDialog(handle as ElectronSurface, 'Sure?');
      await engine.flush!(handle, call());
      expect(errors).toEqual([expect.objectContaining({ code: 'INVALID_STATE', message: expect.stringMatching(/^unhandled confirm dialog: Sure\?/) })]);
      expect(other).toEqual([]);
    } finally {
      await worker.dispose({ signal });
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('app.restart() and app.clearState() in their time', () => {
  /** A surface whose app quits in `quitMs` and launches at once, recording the budget each launch got. */
  function surfaceWith(quitMs: number): { readonly surface: ElectronSurface; readonly quit: ReturnType<typeof vi.fn>; readonly budgets: Budget[]; readonly file: string } {
    const surface = testSurface();
    const file = path.join(surface.dataDirectory(), 'kept');
    writeFileSync(file, 'app data');
    const app = Reflect.get(surface, 'app') as { quit: unknown; launch: unknown };
    const quit = vi.fn(() => new Promise<void>((resolve) => setTimeout(resolve, quitMs)));
    const budgets: Budget[] = [];
    app.quit = quit;
    app.launch = vi.fn((_setup: unknown, _operation: unknown, budget: Budget) => {
      budgets.push(budget);
      return Promise.resolve();
    });
    return { surface, quit, budgets, file };
  }

  const operation = (timeoutMs: number, signal = new AbortController().signal): EngineCall => call(timeoutMs, signal);

  it('quits nothing and deletes no app data for a call already cancelled', async () => {
    const { surface, quit, file } = surfaceWith(0);
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(surface.reset(operation(1000, cancelled.signal))).rejects.toMatchObject({ code: 'CANCELLED', message: expect.stringMatching(/^app\.clearState/) });
    await expect(surface.restart(operation(1000, cancelled.signal))).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(quit).not.toHaveBeenCalled();
    expect(existsSync(file)).toBe(true);
  });

  it('deletes no app data when the quit took the rest of clearState\'s time', async () => {
    const { surface, file } = surfaceWith(400);
    await expect(surface.reset(operation(300))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', message: expect.stringMatching(/^app\.clearState/) });
    expect(existsSync(file)).toBe(true);
  });

  it('quits nothing for a call whose budget already ran out, and says so as a timeout', async () => {
    const { surface, quit, file } = surfaceWith(0);
    const spent = new AbortController();
    spent.abort(new EngineError('OPERATION_TIMEOUT', 'the call ran out of time', { retryable: false }));
    await expect(surface.reset(operation(1000, spent.signal))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(quit).not.toHaveBeenCalled();
    expect(existsSync(file)).toBe(true);
  });

  it('gives the launch after a restart\'s quit what the quit left of the time, not all of it', async () => {
    const { surface, budgets } = surfaceWith(200);
    await surface.restart(operation(1000));
    expect(budgets).toHaveLength(1);
    expect(budgets[0]!.deadline.remaining()).toBeLessThan(850);
  });
});
