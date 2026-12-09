/**
 * `app.logs` and `app.errors`, and a window screen's: the app's console
 * entries and the errors it did not catch, as the engine reported them
 * during one attempt. Kept whole, apart from the trace's clipped app log,
 * and redacted when they arrive and again each time they are read or
 * delivered: the first catches a secret of a session beside this one,
 * which that session takes back when it closes, and the second a secret
 * the attempt learns after an entry arrived.
 */

import { mkdir, open, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { FIRST_SCREEN } from '../engine/contract.ts';
import type { AppLogEntry } from '../engine/index.ts';
import type { TargetSession } from '../engine/surface.ts';
import { ConfigurationError, TestError, truncateUtf8 } from '../internal/errors.ts';
import { rejectUnknownOptions } from '../internal/options.ts';
import type { AppError, LogEntry, LogStream } from '../types.ts';
import { registerProviderKeys } from './secrecy.ts';
import type { StepRecorder } from './steps.ts';

/**
 * Entries each buffer keeps, its oldest dropped first: errors, console
 * errors and warnings, and the other console entries apart, so chatter
 * never pushes an error out.
 */
const LOG_STREAM_LIMIT = 500;

/** Errors the `failOnAppError` failure quotes, the first to arrive; its count tells the rest. */
const QUOTED_APP_ERRORS = 3;

/** UTF-8 bytes of one quoted error, its first line only. */
const QUOTED_APP_ERROR_BYTES = 240;

/** Where an attempt's app log files go, one per context; a report path, so POSIX. */
const APP_LOG_DIR = 'logs';

/**
 * Characters of one text field an app log file keeps. Entries are whole in
 * `app.logs`, and the file keeps them whole up to this length; a longer
 * field is cut, saying how much was left out, so 1,500 entries of an app
 * that logs huge values cannot fill the disk.
 */
const MAX_APP_LOG_FIELD_CHARS = 65_536;

/** One line of an attempt's app log file: a console entry or an uncaught error, told apart by `kind`. */
export type AppLogLine = ({ readonly kind: 'log' } & LogEntry) | ({ readonly kind: 'error' } & AppError);

/** One entry as the store keeps it: redacted with what the attempt knew when it arrived, with the screen it came from, as the engine said. */
interface Kept<T> {
  readonly value: T;
  readonly screenId: string | undefined;
  readonly firstScreen: boolean;
}

/** One kind the store keeps: its buffers, each capped on its own, and the subscriptions that take each new entry. */
interface Kind<T> {
  readonly name: 'logs' | 'errors';
  readonly buffers: readonly Kept<T>[][];
  readonly listeners: Set<(kept: Kept<T>) => void>;
  /** Redacts an entry with what the attempt knows by now. */
  readonly redact: (value: T) => T;
}

/** What the views of one owner read: `app`'s, or one window screen's. */
export interface LogViewParts {
  /** Names the views in errors and steps: `app.logs`, `screen.errors`. */
  readonly owner: 'app' | 'screen';
  /** The screen whose entries the views hold: an engine id, or `FIRST_SCREEN`; undefined for every screen. */
  readonly screen?: string | undefined;
  /** Records `snapshot` as a step. */
  readonly steps: Pick<StepRecorder, 'run'>;
  readonly session: Pick<TargetSession, 'reportsLogs' | 'reportsErrors'>;
}

/**
 * What one attempt keeps of the app's console and errors: a test's, a
 * retry's, a serial group member's, a context's. Each entry takes the next
 * index of one sequence shared by both kinds, from 1.
 */
export class AppLogStore {
  private readonly errorsAndWarnings: Kept<LogEntry>[] = [];
  private readonly infoAndDebug: Kept<LogEntry>[] = [];
  private readonly uncaught: Kept<AppError>[] = [];
  private readonly logs: Kind<LogEntry> = {
    name: 'logs',
    buffers: [this.errorsAndWarnings, this.infoAndDebug],
    listeners: new Set(),
    redact: (entry) => redactLogEntry(entry, this.redact),
  };
  private readonly errors: Kind<AppError> = {
    name: 'errors',
    buffers: [this.uncaught],
    listeners: new Set(),
    redact: (error) => redactAppError(error, this.redact),
  };
  /** Aborts once the attempt's entries end, which ends every subscription. */
  private readonly ended = new AbortController();
  private last = 0;
  /** How many errors arrived, the ones the cap dropped among them, and the ones the session dropped before they reached the store. */
  private uncaughtCount = 0;
  /** The first errors that arrived, kept whatever the cap drops: the ones a `failOnAppError` failure quotes. */
  private readonly firstUncaught: Kept<AppError>[] = [];

  /** `redact` replaces the secrets the attempt knows: when an entry arrives, and again each time it is read or delivered. */
  constructor(private readonly redact: (text: string) => string) {}

  /**
   * Keeps a `console` entry as a log and an `error` entry as an error. A
   * `traceOnly` entry, any other source, and anything after `close` are
   * the trace's alone.
   */
  push(entry: AppLogEntry, at: string): void {
    if (this.ended.signal.aborted || entry.traceOnly === true || (entry.source !== 'console' && entry.source !== 'error')) {
      return;
    }

    registerProviderKeys(process.env);
    this.last += 1;
    const origin = { screenId: entry.screenId, firstScreen: entry.firstScreen === true };
    if (entry.source === 'console') {
      const { level, location } = entry;
      const value: LogEntry = { index: this.last, at, level, text: entry.text ?? '', ...(location === undefined ? {} : { location }) };
      const buffer = level === 'error' || level === 'warning' ? this.errorsAndWarnings : this.infoAndDebug;
      this.keep(this.logs, buffer, { ...origin, value: this.logs.redact(value) });
      return;
    }

    const { name, message, stack } = entry.error ?? { name: '', message: entry.text ?? '', stack: '' };
    this.uncaughtCount += 1;
    const kept = { ...origin, value: this.errors.redact({ index: this.last, at, name, message, stack }) };
    if (this.firstUncaught.length < QUOTED_APP_ERRORS) {
      this.firstUncaught.push(kept);
    }

    this.keep(this.errors, this.uncaught, kept);
  }

  /** Counts `errors` uncaught errors the session dropped while nothing took its entries, unless the attempt's entries ended. */
  dropped(errors: number): void {
    if (this.ended.signal.aborted) {
      return;
    }

    this.uncaughtCount += errors;
  }

  /**
   * How many errors nothing caught arrived, the ones dropped among them,
   * and the first few that arrived, redacted with what the attempt knows now.
   */
  uncaughtErrors(): { readonly count: number; readonly first: readonly AppError[] } {
    // A test may set a provider key after the error arrived, as before a step.
    registerProviderKeys(process.env);
    return { count: this.uncaughtCount, first: this.firstUncaught.map((kept) => this.errors.redact(kept.value)) };
  }

  /** Ends the attempt's entries: nothing more is kept, and every subscription ends. What is kept stays readable. */
  close(): void {
    this.ended.abort();
  }

  /** Every entry kept, console entries and errors, by index, redacted with what the attempt knows by now. */
  lines(): readonly AppLogLine[] {
    registerProviderKeys(process.env);
    return [
      ...this.logs.buffers.flat().map((kept): AppLogLine => ({ kind: 'log', ...this.logs.redact(kept.value) })),
      ...this.uncaught.map((kept): AppLogLine => ({ kind: 'error', ...this.errors.redact(kept.value) })),
    ].toSorted((a, b) => a.index - b.index);
  }

  /** `logs` and `errors` of `app`, or of one window screen. */
  streams({ owner, screen, steps, session }: LogViewParts): { readonly logs: LogStream<LogEntry>; readonly errors: LogStream<AppError> } {
    const matches = (kept: Kept<unknown>): boolean =>
      screen === undefined || (screen === FIRST_SCREEN ? kept.firstScreen : kept.screenId === screen);
    /** The view of `kind`'s entries after index `after`. */
    const stream = <T extends { readonly index: number }>(kind: Kind<T>, after: number): LogStream<T> => {
      const api = `${owner}.${kind.name}`;
      const inView = (kept: Kept<T>): boolean => kept.value.index > after && matches(kept);
      const held = (): Kept<T>[] => kind.buffers.flat().filter(inView).toSorted((a, b) => a.value.index - b.value.index);
      const require = (): void => {
        if (kind.name === 'logs' ? session.reportsLogs : session.reportsErrors) {
          return;
        }

        throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `${api} needs an engine that declares ${kind.name}, and the engine of this target does not`);
      };
      return {
        snapshot: (...args: readonly unknown[]): Promise<readonly T[]> => {
          if (args.length > 0) {
            return Promise.reject(new TestError('INVALID_ARGUMENT', `${api}.snapshot() takes no arguments`));
          }

          return steps.run('resource', `${api}.snapshot`, '', async () => {
            require();
            return held().map((kept) => kind.redact(kept.value));
          });
        },
        watch: (...args: readonly unknown[]): LogStream<T> => {
          if (args.length > 0) {
            throw new TestError('INVALID_ARGUMENT', `${api}.watch() takes no arguments`);
          }

          require();
          return stream(kind, this.last);
        },
        subscribe: (listener: (entry: T) => void, options?: { readonly signal?: AbortSignal }): (() => void) => {
          require();
          if (typeof listener !== 'function') {
            throw new TestError('INVALID_ARGUMENT', `${api}.subscribe() takes the function to call with each entry`);
          }

          rejectUnknownOptions(`${api}.subscribe`, options, ['signal']);
          const signal = options?.signal;
          if (signal !== undefined && !(signal instanceof AbortSignal)) {
            throw new TestError('INVALID_ARGUMENT', `${api}.subscribe() options.signal must be an AbortSignal`);
          }

          let active = true;
          const call = (kept: Kept<T>): void => {
            if (!active || signal?.aborted === true || !inView(kept)) {
              return;
            }

            // A test may set a provider key after the entry arrived, as before a step.
            registerProviderKeys(process.env);
            try {
              const result: unknown = listener(kind.redact(kept.value));
              if (typeof result === 'object' && result !== null && 'then' in result) {
                // Not awaited: a listener's promise that rejects must not reach the process as unhandled.
                Promise.resolve(result).catch(() => undefined);
              }
            } catch {
              // A listener runs inside the engine's notification: what it throws must not stop the entries after it, or the attempt.
            }
          };
          for (const kept of held()) {
            call(kept);
          }

          const stop = signal === undefined ? this.ended.signal : AbortSignal.any([signal, this.ended.signal]);
          if (stop.aborted) {
            return () => undefined;
          }

          const unsubscribe = (): void => {
            active = false;
            kind.listeners.delete(call);
            stop.removeEventListener('abort', unsubscribe);
          };
          stop.addEventListener('abort', unsubscribe, { once: true });
          kind.listeners.add(call);
          return unsubscribe;
        },
      };
    };
    return { logs: stream(this.logs, 0), errors: stream(this.errors, 0) };
  }

  /** Keeps `kept` in `buffer`, dropping its oldest past the limit, and hands it to each subscription of `kind`. */
  private keep<T>(kind: Kind<T>, buffer: Kept<T>[], kept: Kept<T>): void {
    buffer.push(kept);
    if (buffer.length > LOG_STREAM_LIMIT) {
      buffer.shift();
    }

    // A copy: a listener that subscribes again has had this entry from its replay already.
    for (const deliver of Array.from(kind.listeners)) {
      deliver(kept);
    }
  }
}

/**
 * The failure of a test `failOnAppError` fails: how many errors nothing
 * caught arrived in `stores` (the test's, and those of the contexts it
 * made), with the oldest few quoted, one line each. Undefined when none did.
 */
export function uncaughtAppErrorFailure(stores: readonly AppLogStore[]): TestError | undefined {
  const kept = stores.map((store) => store.uncaughtErrors());
  const count = kept.reduce((sum, each) => sum + each.count, 0);
  if (count === 0) {
    return undefined;
  }

  const quoted = kept
    .flatMap((each) => each.first)
    .toSorted((a, b) => a.at.localeCompare(b.at))
    .slice(0, QUOTED_APP_ERRORS)
    .map(quoteAppError);
  const more = count - quoted.length;
  return new TestError(
    'APP_ERROR',
    `the app threw ${count === 1 ? 'an error' : `${count} errors`} nothing caught, and failOnAppError is on: ${quoted.join('; ')}${more > 0 ? `; and ${more} more` : ''}. Read them with app.errors, or set failOnAppError: false on a test that expects them`,
  );
}

/** The first line of `error` as it prints, `name: message`, bounded and quoted. */
function quoteAppError(error: AppError): string {
  const header = error.name === '' || error.message === '' ? error.name + error.message : `${error.name}: ${error.message}`;
  const line = header.split('\n', 1)[0] ?? '';
  const bounded = truncateUtf8(line, QUOTED_APP_ERROR_BYTES);
  return JSON.stringify(bounded === line ? line : `${bounded}...`);
}

/** `entry` with its text and its location's URL redacted. */
function redactLogEntry(entry: LogEntry, redact: (text: string) => string): LogEntry {
  const { location } = entry;
  return {
    ...entry,
    text: redact(entry.text),
    ...(location === undefined ? {} : { location: { ...location, url: redact(location.url) } }),
  };
}

/**
 * `error` with each text field redacted, and its name and message also as
 * the `name: message` header an error prints as: a secret that spans the
 * two is found only there. The message is then what follows the name in
 * the redacted header, or the whole header, with no name, when the secret
 * took the name's end or the `: ` after it.
 */
function redactAppError(error: AppError, redact: (text: string) => string): AppError {
  const name = redact(error.name);
  const message = redact(error.message);
  const stack = redact(error.stack);
  if (error.name === '' || error.message === '') {
    return { ...error, name, message, stack };
  }

  const header = redact(`${error.name}: ${error.message}`);
  if (header === `${name}: ${message}`) {
    return { ...error, name, message, stack };
  }

  if (header.startsWith(`${name}: `)) {
    return { ...error, name, message: header.slice(name.length + 2), stack };
  }

  return { ...error, name: '', message: header, stack };
}

/**
 * Writes `lines` as an app log file, `logs/<name>.jsonl` under `dir`: one
 * JSON object per line, by index, each text field redacted with `redact`,
 * then cut past `MAX_APP_LOG_FIELD_CHARS`. The name is claimed exclusively,
 * so a file already there, one an engine wrote say, is never replaced: the
 * first free `<name>~2.jsonl`, `<name>~3.jsonl`, ... is taken instead.
 * Returns the file's path under `dir`, or undefined when there are no
 * lines: no file is written then.
 */
export async function writeAppLogFile(dir: string, name: string, lines: readonly AppLogLine[], redact: (text: string) => string): Promise<string | undefined> {
  if (lines.length === 0) {
    return undefined;
  }

  await mkdir(path.join(dir, APP_LOG_DIR), { recursive: true });
  for (let copy = 1; ; copy += 1) {
    const relative = path.posix.join(APP_LOG_DIR, `${name}${copy === 1 ? '' : `~${copy}`}.jsonl`);
    let file: FileHandle;
    try {
      file = await open(path.join(dir, relative), 'wx');
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'EEXIST') {
        continue;
      }

      throw cause;
    }

    // Line by line: all of them as one string could pass the longest string the runtime makes.
    const serialized = Readable.from(lines).map((line: AppLogLine): string => {
      if (line.kind === 'log') {
        const { location, ...entry } = redactLogEntry(line, redact);
        const kept: AppLogLine = {
          kind: 'log',
          ...entry,
          text: cutField(entry.text),
          ...(location === undefined ? {} : { location: { ...location, url: cutField(location.url) } }),
        };
        return `${JSON.stringify(kept)}\n`;
      }

      const error = redactAppError(line, redact);
      const kept: AppLogLine = { kind: 'error', ...error, name: cutField(error.name), message: cutField(error.message), stack: cutField(error.stack) };
      return `${JSON.stringify(kept)}\n`;
    });
    await pipeline(serialized, file.createWriteStream());
    return relative;
  }
}

/** `text` cut to `MAX_APP_LOG_FIELD_CHARS`, never inside a surrogate pair, with how much it left out. */
function cutField(text: string): string {
  if (text.length <= MAX_APP_LOG_FIELD_CHARS) {
    return text;
  }

  const last = text.charCodeAt(MAX_APP_LOG_FIELD_CHARS - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? MAX_APP_LOG_FIELD_CHARS - 1 : MAX_APP_LOG_FIELD_CHARS;
  return `${text.slice(0, end)}…[cut: ${text.length - end} more characters]`;
}
