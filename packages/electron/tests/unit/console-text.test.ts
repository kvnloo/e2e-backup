import { describe, expect, it } from 'vitest';
import type { Protocol } from 'devtools-protocol';
import { exceptionEntry, locationOf } from '../../src/console-text.ts';

/** One frame of a stack, its line and column counted from 0 as the protocol counts them. */
function frame(lineNumber: number, columnNumber: number, functionName = 'load'): Protocol.Runtime.CallFrame {
  return { functionName, scriptId: '1', url: 'file:///app/index.js', lineNumber, columnNumber };
}

/** An exception's details as `Runtime.exceptionThrown` reports them. */
function thrown(details: Partial<Protocol.Runtime.ExceptionDetails>): Protocol.Runtime.ExceptionDetails {
  return { exceptionId: 1, text: 'Uncaught', lineNumber: 0, columnNumber: 0, ...details };
}

describe('locationOf', () => {
  it('counts the top frame\'s line and column from 1', () => {
    expect(locationOf({ callFrames: [frame(11, 4), frame(0, 0)] })).toEqual({ url: 'file:///app/index.js', line: 12, column: 5 });
  });

  it('leaves out a line or column of -1, and a frame with no URL', () => {
    expect(locationOf({ callFrames: [frame(-1, -1)] })).toEqual({ url: 'file:///app/index.js' });
    expect(locationOf({ callFrames: [frame(3, -1)] })).toEqual({ url: 'file:///app/index.js', line: 4 });
    expect(locationOf({ callFrames: [{ ...frame(3, 2), url: '' }] })).toBeUndefined();
    expect(locationOf(undefined)).toBeUndefined();
  });
});

describe('exceptionEntry', () => {
  it('reads an error\'s name, message, and stack from its description, with no location', () => {
    const entry = exceptionEntry(thrown({
      exception: { type: 'object', subtype: 'error', className: 'TypeError', description: 'TypeError: x is undefined\n    at load (file:///app/index.js:3:1)' },
      stackTrace: { callFrames: [frame(2, 0)] },
      url: 'file:///app/index.js',
      lineNumber: 2,
    }));
    expect(entry).toEqual({
      source: 'error',
      level: 'error',
      error: { name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x is undefined\n    at load (file:///app/index.js:3:1)' },
    });
  });

  it('names an error thrown with no message', () => {
    const described = (className: string, description: string) => exceptionEntry(thrown({ exception: { type: 'object', subtype: 'error', className, description } })).error;
    expect(described('TypeError', 'TypeError\n    at load (file:///app/index.js:3:1)')).toEqual({ name: 'TypeError', message: '', stack: 'TypeError\n    at load (file:///app/index.js:3:1)' });
    expect(described('Refused', 'Refused\n    at load (file:///app/index.js:3:1)')).toEqual({ name: 'Refused', message: '', stack: 'Refused\n    at load (file:///app/index.js:3:1)' });
    expect(exceptionEntry(thrown({ text: 'Uncaught TypeError', stackTrace: { callFrames: [frame(2, 0)] } })).error)
      .toEqual({ name: 'TypeError', message: '', stack: 'TypeError\n    at load (file:///app/index.js:3:1)' });
  });

  it('keeps a thrown value that is no error as the message', () => {
    expect(exceptionEntry(thrown({ text: 'Uncaught (in promise)', exception: { type: 'string', value: 'TypeError' } })).error).toEqual({ name: '', message: 'TypeError', stack: '' });
    expect(exceptionEntry(thrown({ text: 'Uncaught', exception: { type: 'number', value: 7, description: '7' } })).error).toEqual({ name: '', message: '7', stack: '' });
  });

  it('prints a frame with no position without one', () => {
    const entry = exceptionEntry(thrown({ text: 'Uncaught Error: boom', stackTrace: { callFrames: [frame(-1, -1), frame(4, -1, '')] } }));
    expect(entry.error?.stack).toBe('Error: boom\n    at load (file:///app/index.js)\n    at file:///app/index.js:5');
  });
});
