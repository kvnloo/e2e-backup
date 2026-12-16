import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { performOnNode, type ActionContext } from '../../src/actions.ts';
import { Budget } from '../../src/budget.ts';
import type { DevTools } from '../../src/devtools.ts';
import type { AppWindow } from '../../src/windows.ts';

const made: string[] = [];

afterEach(() => {
  for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** setInputFiles on a node, with no window: the paths are checked before the page is touched. */
function upload(paths: readonly string[]): Promise<void> {
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'e2e-electron-actions-'));
  made.push(projectRoot);
  const budget = { operation: {}, waits: {} } as unknown as Budget;
  return performOnNode({ projectRoot } as ActionContext, {} as AppWindow, 1, { kind: 'setInputFiles', paths }, budget);
}

describe('setInputFiles', () => {
  it('refuses a path the file system cannot read as the test\'s argument, as a missing file', async () => {
    await expect(upload(['missing.txt'])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/no file at/) });
    // ENAMETOOLONG on macOS and Linux; Windows reads a long name as missing.
    await expect(upload(['x'.repeat(300)])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

/**
 * The page-side calls setInputFilePayloads makes, with the arguments of each
 * `setFiles` or `clearFiles` call: on node 1, a file input that takes every
 * check, or, with `chooser`, on node 2, the input of the file chooser node 1
 * opens when it is clicked.
 */
async function attachCalls(files: number, chooser = false): Promise<unknown[][]> {
  const calls: unknown[][] = [];
  const answers: Record<string, unknown> = { isFileInput: !chooser, checkFileInput: { ok: true }, takesFiles: { ok: true }, checkEnabled: { ok: true }, hitTest: { ok: true } };
  const devtools = { callOn: async (_page: unknown, id: number, op: string, ...args: unknown[]) => {
    if (op === 'setFiles' || op === 'clearFiles') calls.push([op, id, ...args.slice(op === 'setFiles' ? 1 : 0)]);
    return answers[op];
  } } as unknown as DevTools;
  let opened: (event: { backendNodeId: number; mode: string }) => void = () => undefined;
  const replies: Record<string, unknown> = { 'DOM.getContentQuads': { quads: [[0, 0, 10, 0, 10, 10, 0, 10]] }, 'Page.getLayoutMetrics': { cssVisualViewport: { clientWidth: 100, clientHeight: 100 } } };
  const session = {
    send: async (method: string) => replies[method] ?? { nodes: [] },
    on: (_event: string, listener: typeof opened) => {
      opened = listener;
      return () => undefined;
    },
  };
  const mouse = { click: async () => opened({ backendNodeId: 2, mode: 'selectSingle' }) };
  const window = { page: { session, mouse } } as unknown as AppWindow;
  const budget = new Budget({ timeoutMs: 1000, signal: new AbortController().signal } as unknown as ConstructorParameters<typeof Budget>[0], 'setInputFiles');
  const payloads = Array.from({ length: files }, (_, at) => ({ name: `f${at}.txt`, mimeType: 'text/plain', buffer: Buffer.from('x') }));
  await performOnNode({ devtools, projectRoot: '/' } as unknown as ActionContext, window, 1, { kind: 'setInputFilePayloads', files: payloads }, budget);
  return calls;
}

describe('setInputFilePayloads', () => {
  it('asks the input the test named to still be in the document when it sets or clears its files', async () => {
    expect(await attachCalls(1)).toEqual([['setFiles', 1, true]]);
    expect(await attachCalls(0)).toEqual([['clearFiles', 1, true]]);
  });

  it('lets the input of a file chooser be outside the document when it sets or clears its files, as an app can open one it never placed', async () => {
    expect(await attachCalls(1, true)).toEqual([['setFiles', 2, false]]);
    expect(await attachCalls(0, true)).toEqual([['clearFiles', 2, false]]);
  });
});

describe('fill', () => {
  it('checks and writes only the control a label named when the fill began, never one the label comes to name', async () => {
    const calls: unknown[][] = [];
    const answers: Record<string, unknown> = { checkEditable: { ok: true }, setValue: null, selectContents: 'selected' };
    // The label text, node 1, names no control when the fill starts; by any later read, the label names node 9.
    let named = 1;
    const devtools = {
      followLabel: async () => {
        const answer = named;
        named = 9;
        return answer;
      },
      callOn: async (_page: unknown, id: number, op: string) => {
        calls.push([id, op]);
        return answers[op];
      },
    } as unknown as DevTools;
    const keyboard = { insertText: async (text: string) => calls.push(['keyboard', 'insertText', text]) };
    const window = { page: { session: { send: async () => ({ nodes: [] }) }, keyboard } } as unknown as AppWindow;
    const budget = new Budget({ timeoutMs: 1000, signal: new AbortController().signal, origin: 'test' }, 'fill');

    await performOnNode({ devtools, projectRoot: '/' } as unknown as ActionContext, window, 1, { kind: 'fill', value: 'Ada', sensitive: false }, budget);

    expect(calls).toEqual([[1, 'checkEditable'], [1, 'setValue'], [1, 'selectContents'], ['keyboard', 'insertText', 'Ada']]);
  });
});
