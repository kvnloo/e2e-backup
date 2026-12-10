/**
 * `app.logs` and `app.errors`, and a window screen's: the app's console
 * entries and the errors it did not catch, as the engine reported them
 * during one attempt. Redacted when they arrive and again each time they
 * are read: the first catches a secret of a session beside this one, which
 * that session takes back when it closes, and the second a secret the
 * attempt learns after an entry arrived. A field is cut past
 * `MAX_APP_LOG_FIELD_CHARS` once it is redacted on arrival, so an app that
 * logs megabytes in a loop holds no more than the cap times the entries
 * kept.
 */

import { FIRST_SCREEN } from '../engine/contract.ts';
import type { AppLogEntry, TargetSession } from '../engine/surface.ts';
import { redactErrorParts } from '../engine/session-routes.ts';
import { ConfigurationError, TestError } from '../internal/errors.ts';
import type { AppError, LogEntry, LogStream } from '../types.ts';
import { registerProviderKeys } from './secrecy.ts';
import type { StepRecorder } from './steps.ts';

/**
 * Entries each buffer keeps, its oldest dropped first: errors, console
 * errors and warnings, and the other console entries apart, so chatter
 * never pushes an error out.
 */
const LOG_STREAM_LIMIT = 500;

/** Characters a kept field holds at most: a cut one says how much it left out. */
const MAX_APP_LOG_FIELD_CHARS = 65_536;

/** One entry as the store keeps it, with its place in the one sequence both kinds share and the screen it came from, as the engine said. */
interface Kept<T> {
  readonly index: number;
  readonly value: T;
  readonly screenId: string | undefined;
  readonly firstScreen: boolean;
}

/** One kind the store keeps: its buffers, each capped on its own. */
interface Kind<T> {
  readonly name: 'logs' | 'errors';
  readonly buffers: readonly Kept<T>[][];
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
    redact: (entry) => redactLogEntry(entry, this.redact),
  };
  private readonly errors: Kind<AppError> = {
    name: 'errors',
    buffers: [this.uncaught],
    redact: (error) => redactErrorParts(error, this.redact),
  };
  private last = 0;

  /** `redact` replaces the secrets the attempt knows: when an entry arrives, and again each time it is read. */
  constructor(private readonly redact: (text: string) => string) {}

  /** Keeps a `console` entry as a log and an `error` entry as an error. A `traceOnly` entry, and any other source, are the trace's alone. */
  push(entry: AppLogEntry, at: string): void {
    if (entry.traceOnly === true || (entry.source !== 'console' && entry.source !== 'error')) {
      return;
    }

    registerProviderKeys(process.env);
    this.last += 1;
    const origin = { screenId: entry.screenId, firstScreen: entry.firstScreen === true };
    if (entry.source === 'console') {
      const { level, location } = entry;
      const buffer = level === 'error' || level === 'warning' ? this.errorsAndWarnings : this.infoAndDebug;
      const redacted = this.logs.redact({ at, level, text: entry.text, ...(location === undefined ? {} : { location }) });
      keep(buffer, { index: this.last, ...origin, value: { ...redacted, text: cutField(redacted.text), ...(redacted.location === undefined ? {} : { location: { ...redacted.location, url: cutField(redacted.location.url) } }) } });
      return;
    }

    const { name, message, stack } = entry.error ?? { name: '', message: entry.text, stack: '' };
    const redacted = this.errors.redact({ at, name, message, stack });
    keep(this.uncaught, { index: this.last, ...origin, value: { ...redacted, name: cutField(redacted.name), message: cutField(redacted.message), stack: cutField(redacted.stack) } });
  }

  /** `logs` and `errors` of `app`, or of one window screen. */
  streams({ owner, screen, steps, session }: LogViewParts): { readonly logs: LogStream<LogEntry>; readonly errors: LogStream<AppError> } {
    const matches = (kept: Kept<unknown>): boolean => screen === undefined || (screen === FIRST_SCREEN ? kept.firstScreen : kept.screenId === screen);
    /** The view of `kind`'s entries after index `after`. */
    const stream = <T>(kind: Kind<T>, after: number): LogStream<T> => {
      const api = `${owner}.${kind.name}`;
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
            // A test may set a provider key after the entry arrived, as before a step.
            registerProviderKeys(process.env);
            return kind.buffers
              .flat()
              .filter((kept) => kept.index > after && matches(kept))
              .toSorted((a, b) => a.index - b.index)
              .map((kept) => kind.redact(kept.value));
          });
        },
        watch: (...args: readonly unknown[]): LogStream<T> => {
          if (args.length > 0) {
            throw new TestError('INVALID_ARGUMENT', `${api}.watch() takes no arguments`);
          }

          require();
          return stream(kind, this.last);
        },
      };
    };
    return { logs: stream(this.logs, 0), errors: stream(this.errors, 0) };
  }
}

/** Keeps `value` in `buffer`, dropping its oldest past the limit. */
function keep<T>(buffer: T[], value: T): void {
  buffer.push(value);
  if (buffer.length > LOG_STREAM_LIMIT) {
    buffer.shift();
  }
}

/** `text` cut to `MAX_APP_LOG_FIELD_CHARS`, never inside a surrogate pair, with how much it left out. */
function cutField(text: string): string {
  if (text.length <= MAX_APP_LOG_FIELD_CHARS) {
    return text;
  }

  let end = MAX_APP_LOG_FIELD_CHARS;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }

  return `${text.slice(0, end)}…[cut: ${text.length - end} more characters]`;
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
