import { TestError, type EngineCall, type EngineStepFactory, type EngineStepOptions, type Screen } from '@e2e-dev/core/engine';
import { describe, expect, it, vi } from 'vitest';
import type { AppProcess, LaunchExtra, LaunchSetup } from '../../src/app-process.ts';
import { electronExtension } from '../../src/electron.ts';
import type { ElectronSurface } from '../../src/surface.ts';
import { call, testSurface } from './helpers/surface.ts';
import { testSteps } from './helpers/steps.ts';

/** A surface whose app launches nothing, recording what each launch was given on top of the target's. */
function launching(): { readonly surface: ElectronSurface; readonly extras: (LaunchExtra | undefined)[] } {
  const surface = testSurface();
  const app = Reflect.get(surface, 'app') as AppProcess;
  const extras: (LaunchExtra | undefined)[] = [];
  vi.spyOn(app, 'quit').mockResolvedValue(undefined);
  vi.spyOn(app, 'launch').mockImplementation(async (setup: LaunchSetup) => void extras.push(setup.extra));
  return { surface, extras };
}

describe('launch options', () => {
  it('keeps what context.restart(options) added for a later plain restart and electron.launch()', async () => {
    const { surface, extras } = launching();
    const extension = electronExtension(surface, testSteps(5_000), {} as Screen);
    await extension.restart!({ env: { FOO: 'bar' } });
    await surface.restart(call());
    await extension.aliases!.electron.launch();
    expect(extras.map((extra) => extra?.env)).toEqual([{ FOO: 'bar' }, { FOO: 'bar' }, { FOO: 'bar' }]);
    await extension.restart!({});
    expect(extras.at(-1)?.env).toEqual({});
  });

  it('names electron.launch() in what it refuses', async () => {
    const { surface } = launching();
    const electron = electronExtension(surface, testSteps(5_000), {} as Screen).aliases!.electron;
    await expect(electron.launch({ bogus: true } as never)).rejects.toThrow(/electron\.launch\(\) options/);
  });
});

describe('a launching step\'s check', () => {
  /** Steps whose launching ones record `launch` once their check passes, as the harness launches between the two. */
  const recording = (log: string[]): EngineStepFactory =>
    <Args extends unknown[], Result>(options: EngineStepOptions<Args>, run: (call: EngineCall, ...args: Args) => Promise<Result>) =>
      async (...args: Args): Promise<Result> => {
        options.check?.(...args);
        if (options.launches === true) log.push(`launch:${options.name}`);
        return await run(call(), ...args);
      };

  it.each([
    ['context.waitForURL', (members: Record<string, (...args: unknown[]) => Promise<unknown>>) => members['waitForURL']!('relative/path')],
    ['context.waitForDownload', (members: Record<string, (...args: unknown[]) => Promise<unknown>>) => members['waitForDownload']!('not a function')],
    ['electron.window', (_members: unknown, electron: Record<string, (...args: unknown[]) => Promise<unknown>>) => electron['window']!({})],
    ['electron.waitForWindow', (_members: unknown, electron: Record<string, (...args: unknown[]) => Promise<unknown>>) => electron['waitForWindow']!(42)],
    ['context.keyboard.press', (_members: unknown, electron: Record<string, (...args: unknown[]) => Promise<unknown>>) => (electron['keyboard'] as unknown as Record<string, (key: unknown) => Promise<unknown>>)['press']!('Shift+Nope')],
  ] as const)('refuses bad arguments to %s before the app launches', async (_name, act) => {
    const log: string[] = [];
    const extension = electronExtension({} as ElectronSurface, recording(log), {} as Screen);
    const members = extension.context as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const electron = extension.aliases!.electron as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    await expect(act(members, electron)).rejects.toBeInstanceOf(Error);
    expect(log).toEqual([]);
  });

  it('launches for context.waitForDownload', () => {
    const log: string[] = [];
    const extension = electronExtension({ waitForDownload: async () => ({ path: '/x', suggestedFilename: 'x' }) } as unknown as ElectronSurface, recording(log), {} as Screen);
    const members = extension.context as unknown as { waitForDownload(trigger: () => Promise<void>): Promise<unknown> };
    return members.waitForDownload(async () => undefined).then(() => expect(log).toEqual(['launch:context.waitForDownload']));
  });

  it('keeps TestError for a refused argument', async () => {
    const extension = electronExtension({} as ElectronSurface, recording([]), {} as Screen);
    const electron = extension.aliases!.electron;
    await expect(electron.waitForWindow(42 as never)).rejects.toBeInstanceOf(TestError);
  });
});
