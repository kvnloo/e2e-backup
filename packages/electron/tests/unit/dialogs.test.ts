import { describe, expect, it } from 'vitest';
import { DialogRouter } from '../../src/dialogs.ts';

const dialog = (message: string, answers: boolean[] = []) => ({ type: 'confirm' as const, message, answer: (accept: boolean) => Promise.resolve(void answers.push(accept)) });

describe('DialogRouter', () => {
  it('dismisses a dialog nothing answers and holds the first failure for the next step, once', async () => {
    const errors: unknown[] = [];
    const answers: boolean[] = [];
    const router = new DialogRouter((error) => errors.push(error));
    router.dispatch(dialog('Delete?', answers));
    router.dispatch(dialog('Really?', answers));
    await router.settled();
    expect(answers).toEqual([false, false]);
    expect(router.take()).toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/^unhandled confirm dialog: Delete\?/) });
    expect(router.take()).toBeUndefined();
    expect(errors).toEqual([]);
  });

  it('reports through onError, once, the failure no step took', async () => {
    const errors: unknown[] = [];
    const router = new DialogRouter((error) => errors.push(error));
    router.dispatch(dialog('Delete?'));
    await router.settled();
    router.report();
    router.report();
    expect(errors).toEqual([expect.objectContaining({ code: 'INVALID_STATE', message: expect.stringMatching(/^unhandled confirm dialog: Delete\?/) })]);
    expect(router.take()).toBeUndefined();
  });

  it('holds a handler that failed, answering the dialog all the same, and survives a listener that throws', async () => {
    const answers: boolean[] = [];
    const router = new DialogRouter(() => {
      throw new Error('listener broke');
    });
    router.add(() => {
      throw new Error('handler broke');
    });
    router.dispatch(dialog('Delete?', answers));
    await expect(router.settled()).resolves.toBeUndefined();
    expect(answers).toEqual([false]);
    expect(() => router.report()).not.toThrow();
  });

  it('holds nothing for a dialog its handler answered', async () => {
    const answers: boolean[] = [];
    const router = new DialogRouter();
    router.add('accept');
    router.dispatch(dialog('Delete?', answers));
    await router.settled();
    expect(answers).toEqual([true]);
    expect(router.take()).toBeUndefined();
  });
});
