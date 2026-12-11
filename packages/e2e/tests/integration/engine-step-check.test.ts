/** An engine step's `check` refuses its arguments before `launches` launches the app. */
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { launch } from '@e2e-dev/core';
import { TestError } from '@e2e-dev/core/engine';
import { createFakeEngine, FAKE_APP } from '../helpers/fake-engine.ts';

const PROJECTS = path.join(import.meta.dirname, '..', 'tmp-projects');

describe('engine step check', () => {
  it('fails a call its check refuses without launching the app, and launches for one it takes', async () => {
    mkdirSync(PROJECTS, { recursive: true });
    let launches = 0;
    const fake = createFakeEngine({
      autoLaunch: () => void (launches += 1),
      extend: (calls) => (_handle, step) => ({
        context: {
          typed: step(
            {
              name: 'context.typed', launches: true,
              check: (text: unknown) => {
                if (typeof text !== 'string') throw new TestError('INVALID_ARGUMENT', 'context.typed takes a string');
              },
            },
            async (_call, text: unknown) => void calls.push(String(text)),
          ),
        },
      }),
    });
    const context = await launch(fake.engine, { cwd: mkdtempSync(path.join(PROJECTS, 'step-check-')), app: FAKE_APP });
    try {
      const typed = (context as unknown as { readonly typed: (text: unknown) => Promise<void> }).typed;
      await expect(typed(42)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect(launches).toBe(0);
      await typed('hello');
      expect(launches).toBe(1);
    } finally {
      await context.dispose();
    }
  });

  it('fails a call whose numeric timeout is invalid without launching the app', async () => {
    mkdirSync(PROJECTS, { recursive: true });
    let launches = 0;
    const fake = createFakeEngine({
      autoLaunch: () => void (launches += 1),
      extend: (calls) => (_handle, step) => ({
        context: {
          typed: step({ name: 'context.typed', launches: true, timeout: (_text: string, timeout?: number) => timeout }, async (_call, text: string) => void calls.push(text)),
        },
      }),
    });
    const context = await launch(fake.engine, { cwd: mkdtempSync(path.join(PROJECTS, 'step-check-')), app: FAKE_APP });
    try {
      const typed = (context as unknown as { readonly typed: (text: string, timeout?: number) => Promise<void> }).typed;
      await expect(typed('a', -1)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('context.typed timeout') });
      await expect(context.screen.navigate('/a', { timeout: -1 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('screen.navigate timeout') });
      await expect(context.screen.back({ timeout: Number.NaN })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('screen.back timeout') });
      expect(launches).toBe(0);
      expect(fake.extensionCalls).toEqual([]);
    } finally {
      await context.dispose();
    }
  });
});
