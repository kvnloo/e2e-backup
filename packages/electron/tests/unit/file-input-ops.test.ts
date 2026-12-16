/**
 * The page side of `setFiles`, run as source text the way `devtools.ts`
 * sends it, against a scripted file input: an input the test named must
 * still be in the document, and a file chooser's input need not be.
 */

import { describe, expect, it } from 'vitest';
import { nodeOp } from '../../src/in-page/node-ops.ts';

/** `Element` as `setFiles` reads it: whether it is in the document. */
class FakeElement extends EventTarget {
  constructor(readonly isConnected: boolean) {
    super();
  }
}

/** A file input, in the document or not, that keeps the files it is given. */
class FakeInput extends FakeElement {
  readonly type = 'file';
  files: readonly File[] | null = null;
}

/** `DataTransfer` as `setFiles` uses it: a list that items are added to. */
class FakeDataTransfer {
  readonly files: File[] = [];
  readonly items = { add: (file: File) => this.files.push(file) };
}

const NOTE = [{ name: 'note.txt', mimeType: 'text/plain', base64: btoa('note') }];

/** Runs `setFiles` on `input` with the fakes as the page's classes, and returns the names of the change events it fired. */
function setFiles(input: FakeInput, inDocument: boolean): string[] {
  const fired: string[] = [];
  input.addEventListener('change', (event) => fired.push(event.type));
  const run = new Function('Element', 'HTMLInputElement', 'DataTransfer', `return (${nodeOp.toString()})`)(FakeElement, FakeInput, FakeDataTransfer) as (node: FakeInput, name: 'setFiles', args: [typeof NOTE, boolean]) => void;
  run(input, 'setFiles', [NOTE, inDocument]);
  return fired;
}

describe('setFiles', () => {
  it('refuses an input the test named once it is out of the document, and gives it no files', () => {
    const input = new FakeInput(false);
    expect(() => setFiles(input, true)).toThrow('Node is detached: it is no longer in the document');
    expect(input.files).toBeNull();
  });

  it('gives files to a file chooser\'s input outside the document, and fires its change event', () => {
    const input = new FakeInput(false);
    expect(setFiles(input, false)).toEqual(['change']);
    expect(input.files?.map((file) => file.name)).toEqual(['note.txt']);
  });
});
