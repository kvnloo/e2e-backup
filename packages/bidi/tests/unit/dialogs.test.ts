import { describe, expect, it } from 'vitest';
import { DialogRouter, type Dialog, type OpenedDialog } from '../../src/dialogs.ts';

const opened = (message: string): OpenedDialog => ({ type: 'alert', message, defaultValue: '', answer: () => Promise.resolve() });

describe('DialogRouter', () => {
  it('holds an unhandled dialog, the first of several, for the next step, once', () => {
    const reported: Error[] = [];
    const router = new DialogRouter((error) => reported.push(error));
    router.dispatch(opened('hello'));
    router.dispatch(opened('again'));
    expect(router.take()?.message).toMatch(/unhandled alert dialog: hello/);
    expect(router.take()).toBeUndefined();
    expect(reported).toEqual([]);
  });

  it('reports through onError, once, the failure no step took', () => {
    const reported: Error[] = [];
    const router = new DialogRouter((error) => reported.push(error));
    router.dispatch(opened('hello'));
    router.report();
    router.report();
    expect(reported.map(({ message }) => message)).toEqual([expect.stringMatching(/unhandled alert dialog: hello/)]);
    expect(router.take()).toBeUndefined();
  });

  it('sends one answer per dialog, and fails a second one the handler gives', async () => {
    const reported: Error[] = [];
    const router = new DialogRouter((error) => reported.push(error));
    const answers: boolean[] = [];
    router.add(async (dialog) => {
      await dialog.accept();
      await dialog.dismiss();
    });
    router.dispatch({ ...opened('twice'), answer: (accept) => {
      answers.push(accept);
      return Promise.resolve();
    } });
    await router.settled();
    expect(answers).toEqual([true]);
    expect(router.take()?.message).toMatch(/already answered/);
  });

  it('sends one answer when a handler calls accept and dismiss at once', async () => {
    const reported: Error[] = [];
    const router = new DialogRouter((error) => reported.push(error));
    const answers: boolean[] = [];
    router.add(async (dialog) => {
      await Promise.all([dialog.accept(), dialog.dismiss()]);
    });
    router.dispatch({ ...opened('both'), answer: async (accept) => {
      answers.push(accept);
      await new Promise((resolve) => setImmediate(resolve));
    } });
    await router.settled();
    expect(answers).toEqual([true]);
    expect(router.take()?.message).toMatch(/already answered/);
  });

  it('reports an answer a handler started without awaiting it, once that answer failed', async () => {
    const reported: Error[] = [];
    const router = new DialogRouter((error) => reported.push(error));
    const answers: boolean[] = [];
    router.add((dialog) => {
      void dialog.accept();
    });
    router.dispatch({ ...opened('unawaited'), answer: async (accept) => {
      answers.push(accept);
      await new Promise((resolve) => setImmediate(resolve));
      if (accept) throw new Error('the browser refused the answer');
    } });
    await router.settled();
    expect(answers).toEqual([true, false]);
    expect(router.take()?.message).toMatch(/refused/);
  });

  it('reports a second answer a handler started without awaiting either', async () => {
    const reported: Error[] = [];
    const router = new DialogRouter((error) => reported.push(error));
    const answers: boolean[] = [];
    router.add((dialog) => {
      void dialog.accept();
      void dialog.dismiss();
    });
    router.dispatch({ ...opened('both unawaited'), answer: async (accept) => {
      answers.push(accept);
      await new Promise((resolve) => setImmediate(resolve));
    } });
    await router.settled();
    expect(answers).toEqual([true]);
    expect(router.take()?.message).toMatch(/already answered/);
  });

  it('refuses a kept callback once the router dismissed the dialog itself', async () => {
    const reported: Error[] = [];
    const router = new DialogRouter((error) => reported.push(error));
    const answers: boolean[] = [];
    let kept: Dialog | undefined;
    router.add((dialog) => {
      kept = dialog;
    });
    router.dispatch({ ...opened('kept'), answer: (accept) => {
      answers.push(accept);
      return Promise.resolve();
    } });
    await router.settled();
    expect(router.take()?.message).toMatch(/returned without calling accept or dismiss/);
    await expect(kept!.accept('late')).rejects.toThrow(/already answered/);
    expect(answers).toEqual([false]);
  });

  it('refuses a kept callback once the router dismissed the dialog of a failed handler', async () => {
    const reported: Error[] = [];
    const router = new DialogRouter((error) => reported.push(error));
    const answers: boolean[] = [];
    let kept: Dialog | undefined;
    router.add((dialog) => {
      kept = dialog;
      throw new Error('the handler broke');
    });
    router.dispatch({ ...opened('broken'), answer: (accept) => {
      answers.push(accept);
      return Promise.resolve();
    } });
    await router.settled();
    expect(router.take()?.message).toMatch(/the handler broke/);
    await expect(kept!.dismiss()).rejects.toThrow(/already answered/);
    expect(answers).toEqual([false]);
  });

  it('reports nothing once the handle closed, from a handler still running', async () => {
    const reported: Error[] = [];
    const router = new DialogRouter((error) => reported.push(error));
    let release: () => void = () => undefined;
    router.add(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      throw new Error('late handler failure');
    });
    router.dispatch(opened('late'));
    router.close();
    release();
    await router.settled();
    router.dispatch(opened('after'));
    await router.settled();
    router.report();
    expect(router.take()).toBeUndefined();
    expect(reported).toEqual([]);
  });
});
