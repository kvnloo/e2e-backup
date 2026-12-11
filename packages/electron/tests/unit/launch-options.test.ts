import type { Screen } from '@e2e-dev/core/engine';
import { describe, expect, it, vi } from 'vitest';
import type { AppProcess, LaunchExtra, LaunchSetup } from '../../src/app-process.ts';
import { electronExtension } from '../../src/electron.ts';
import type { ElectronSurface } from '../../src/surface.ts';
import { testSurface } from './helpers/surface.ts';
import { testSteps } from './helpers/steps.ts';

/** A surface whose app launches nothing, recording what each launch was given on top of the target's, and running from a launch until a quit. */
function launching(): { readonly surface: ElectronSurface; readonly extras: (LaunchExtra | undefined)[] } {
  const surface = testSurface();
  const app = Reflect.get(surface, 'app') as AppProcess;
  const extras: (LaunchExtra | undefined)[] = [];
  let running = false;
  vi.spyOn(app, 'running', 'get').mockImplementation(() => running);
  vi.spyOn(app, 'quit').mockImplementation(async () => void (running = false));
  vi.spyOn(app, 'launch').mockImplementation(async (setup: LaunchSetup) => {
    extras.push(setup.extra);
    running = true;
  });
  return { surface, extras };
}

describe('launch options', () => {
  it('opens once, keeps a running app as it is, refuses new options until close() or restart, and relaunches on restart', async () => {
    const { surface, extras } = launching();
    const extension = electronExtension(surface, testSteps(5_000), {} as Screen);
    const context = extension.context as unknown as { close?: unknown; launch?: unknown };
    expect(context.close).toBeUndefined();
    expect(context.launch).toBeUndefined();
    await extension.appOpen!({ env: { FOO: 'bar' } });
    await extension.appOpen!();
    expect(extras).toHaveLength(1);
    await expect(extension.appOpen!({ env: { FOO: 'baz' } })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining('the app is already running; pass { restart: true } or call app.close() first'),
    });
    await extension.appOpen!({ restart: true, env: { FOO: 'baz' } });
    expect(extras.map((extra) => extra?.env)).toEqual([{ FOO: 'bar' }, { FOO: 'baz' }]);
    await surface.closeApp({ signal: new AbortController().signal, timeoutMs: 5_000, origin: 'test' });
    // What an earlier open added stays for an open that adds nothing.
    await extension.appOpen!({ timeout: 5_000 });
    expect(extras.map((extra) => extra?.env)).toEqual([{ FOO: 'bar' }, { FOO: 'baz' }, { FOO: 'baz' }]);
    await surface.closeApp({ signal: new AbortController().signal, timeoutMs: 5_000, origin: 'test' });
    await extension.appOpen!({ env: {} });
    expect(extras.at(-1)?.env).toEqual({});
    await expect(extension.appOpen!({ restart: 'yes' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('relaunches on the deprecated electron.launch(), keeping what app.open(options) added', async () => {
    const { surface, extras } = launching();
    const extension = electronExtension(surface, testSteps(5_000), {} as Screen);
    await extension.appOpen!({ env: { FOO: 'bar' } });
    await extension.aliases!.electron.launch();
    expect(extras.map((extra) => extra?.env)).toEqual([{ FOO: 'bar' }, { FOO: 'bar' }]);
  });

  it('names the call in what it refuses', async () => {
    const { surface } = launching();
    const extension = electronExtension(surface, testSteps(5_000), {} as Screen);
    await expect(extension.aliases!.electron.launch({ bogus: true } as never)).rejects.toThrow(/electron\.launch\(\) options/);
    await expect(extension.appOpen!({ bogus: true })).rejects.toThrow(/app\.open\(\) options/);
  });

  it.each([
    ['electron.waitForURL', (_members: unknown, electron: Record<string, (...args: unknown[]) => Promise<unknown>>) => electron['waitForURL']!('relative/path')],
    ['context.waitForDownload', (members: Record<string, (...args: unknown[]) => Promise<unknown>>) => members['waitForDownload']!('not a function')],
    ['electron.window', (_members: unknown, electron: Record<string, (...args: unknown[]) => Promise<unknown>>) => electron['window']!({})],
    ['electron.waitForWindow', (_members: unknown, electron: Record<string, (...args: unknown[]) => Promise<unknown>>) => electron['waitForWindow']!(42)],
    ['context.keyboard.press', (_members: unknown, electron: Record<string, (...args: unknown[]) => Promise<unknown>>) => (electron['keyboard'] as unknown as Record<string, (key: unknown) => Promise<unknown>>)['press']!('Shift+Nope')],
  ] as const)('refuses bad arguments to %s as the call it is', async (_name, act) => {
    const extension = electronExtension({} as ElectronSurface, testSteps(5_000), {} as Screen);
    const members = extension.context as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const electron = extension.aliases!.electron as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    await expect(act(members, electron)).rejects.toMatchObject({ code: expect.stringMatching(/INVALID_ARGUMENT|UNSUPPORTED_CAPABILITY/) });
  });
});
