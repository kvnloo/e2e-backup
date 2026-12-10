/**
 * The text of a console call, and where it was made, and an exception
 * nothing caught as a `pageError` event, from what the DevTools protocol
 * reports them with.
 */

import type { Protocol } from 'devtools-protocol';
import type { EngineEvent, LogLevel, LogLocation } from '@e2e-dev/core/engine';

/** A console call's arguments as one line, the way a terminal would print them. */
export function consoleText(args: readonly Protocol.Runtime.RemoteObject[]): string {
  return args.map(argumentText).join(' ');
}

function argumentText(arg: Protocol.Runtime.RemoteObject): string {
  if (arg.unserializableValue !== undefined) return arg.unserializableValue;
  if (arg.type === 'string') return String(arg.value);
  if (arg.type === 'undefined') return 'undefined';
  if (arg.type !== 'object' && arg.type !== 'function') return String(arg.value);
  if (arg.subtype === 'null') return 'null';
  // An error prints as its stack does; a plain object or array as the preview the protocol sends with it.
  if (arg.subtype === 'error' || arg.preview === undefined) return arg.description ?? arg.type;
  return previewText(arg.preview);
}

function previewText(preview: Protocol.Runtime.ObjectPreview): string {
  const more = preview.overflow ? ', …' : '';
  if (preview.subtype === 'array') return `[${preview.properties.map((property) => property.value ?? property.type).join(', ')}${more}]`;
  return `{${preview.properties.map((property) => `${property.name}: ${property.value ?? property.type}`).join(', ')}${more}}`;
}

/** A console call's type (`log`, `warning`, `trace`) as a `console` event's level. */
export function levelOf(type: string): LogLevel {
  if (type === 'error' || type === 'assert') return 'error';
  if (type === 'warning') return 'warning';
  if (type === 'debug' || type === 'trace') return 'debug';
  return 'info';
}

/** A line or column counted from 1, from the protocol's count from 0; undefined for the `-1` of a frame with no position. */
function position(fromZero: number): number | undefined {
  return Number.isSafeInteger(fromZero) && fromZero >= 0 ? fromZero + 1 : undefined;
}

/** Where the top frame of a stack is, 1-based as `LogLocation` counts. */
export function locationOf(stackTrace: Protocol.Runtime.StackTrace | undefined): LogLocation | undefined {
  const frame = stackTrace?.callFrames[0];
  if (frame === undefined || frame.url === '') return undefined;
  const line = position(frame.lineNumber);
  const column = position(frame.columnNumber);
  return { url: frame.url, ...(line === undefined ? {} : { line }), ...(column === undefined ? {} : { column }) };
}

/** An error name at the start of an error's first line, `TypeError` of `TypeError: x is undefined`. */
const ERROR_NAME = /^([A-Za-z_$][\w$]*): /;

/** The whole first line of an error thrown with no message, such as `TypeError` of `throw new TypeError()`. */
const BARE_ERROR_NAME = /^(?:[A-Za-z_$][\w$]*)?Error$/;

/** What V8 puts before an exception's message in the text of one it reports with no exception object. */
const UNCAUGHT = /^Uncaught (?:\(in promise\) )?/;

/**
 * An exception nothing in the page caught, as a `pageError` event: the parts
 * `app.errors` returns, which the trace's line is made of. The protocol describes an `Error` by its
 * stack, which starts with its name and message, or with its name alone
 * when it has no message, and anything else thrown by its value. Some
 * arrive with no exception object, only the line V8 printed
 * (`Uncaught TypeError: x is undefined`) and the frames, as one thrown by a
 * function `screen.evaluate` ran does: those are read into the same shape.
 * The stack is cut from the message where its first frame starts, as
 * Playwright cuts a page error from the same event.
 */
export function exceptionEvent(details: Protocol.Runtime.ExceptionDetails): Extract<EngineEvent, { type: 'pageError' }> {
  const { exception } = details;
  const described = exception === undefined
    ? [details.text.replace(UNCAUGHT, ''), ...(details.stackTrace?.callFrames ?? []).map(frameLine)].join('\n')
    : (exception.description ?? String(exception.value));
  const lines = described.split('\n');
  const frames = lines.findIndex((line) => line.startsWith('    at '));
  const head = frames === -1 ? described : lines.slice(0, frames).join('\n');
  // An error with no message is described by its name alone; a thrown string that reads like one is no error.
  const bare = (exception === undefined || exception.subtype === 'error') && (head === exception?.className || BARE_ERROR_NAME.test(head));
  const name = ERROR_NAME.exec(head)?.[1] ?? (bare ? head : undefined);
  return {
    type: 'pageError',
    error: { name: name ?? '', message: name === undefined ? head : head.slice(name.length + 2), stack: frames === -1 ? '' : described },
  };
}

/** One frame as a V8 stack prints it, counting from 1: `    at load (file:///app/index.js:12:5)`, without a position the protocol did not give. */
function frameLine(frame: Protocol.Runtime.CallFrame): string {
  const line = position(frame.lineNumber);
  const column = position(frame.columnNumber);
  const at = `${frame.url}${line === undefined ? '' : `:${line}${column === undefined ? '' : `:${column}`}`}`;
  return frame.functionName === '' ? `    at ${at}` : `    at ${frame.functionName} (${at})`;
}
