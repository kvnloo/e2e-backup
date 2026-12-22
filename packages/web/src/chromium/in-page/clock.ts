import type { ClockCall } from '../../clock.ts';

interface Controller {
  now(): number;
  running(): boolean;
  countTimers(): number;
  install(ms: number): void;
  fastForward(ms: number): Promise<void>;
  runFor(ms: number): Promise<void>;
  pauseAt(ms: number): Promise<void>;
  resume(): void;
  setFixedTime(ms: number): void;
  setSystemTime(ms: number): void;
  shift(ms: number): void;
}

interface Timer {
  readonly id: number;
  due: number;
  readonly interval: { readonly delay: number; origin: number; count: number } | undefined;
  readonly fire: () => void;
}

export function clockControl(call?: ClockCall, frameChannel?: string): void | Promise<void> {
  const {
    AbortController, AbortSignal, Date, DOMException, Error, Event, EventTarget, Intl, Map, Math, MessageChannel, Number, Object, Promise, Proxy, Reflect, String, Symbol,
  } = globalThis;
  const existing = Reflect.get(globalThis, '__pwClock') as { controller: Controller } | undefined;
  if (existing !== undefined) {
    if (call === undefined) return;
    return call.method === 'resume' ? existing.controller.resume() : existing.controller[call.method](call.ms);
  }

  const NativeDate = Date;
  const nativeDateNow = NativeDate.now;
  const nativePerfNow = performance.now.bind(performance);
  const realNow = (): number => Math.ceil(nativePerfNow());
  const builtins = {
    setTimeout: window.setTimeout.bind(window),
    clearTimeout: window.clearTimeout.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  };
  const tasks: (() => void)[] = [];
  const channel = new MessageChannel();
  channel.port1.addEventListener('message', () => tasks.shift()?.());
  channel.port1.start();
  const ping = channel.port2.postMessage.bind(channel.port2);
  const postTask = (task: () => void): void => {
    tasks.push(task);
    ping(null);
  };
  const timers = new Map<number, Timer>();
  let nextId = 1_000_000_000;
  let ticks = 0;
  let anchor = realNow();
  let origin = 0;
  let timeOrigin: number | undefined;
  let fixed: number | undefined;
  let paused = false;
  let advancing = false;
  let wake: number | undefined;
  let draining = false;

  const elapsed = (): number => ticks + (paused || advancing ? 0 : realNow() - anchor);
  const now = (): number => fixed ?? origin + Math.floor(elapsed());
  const pin = (): void => {
    ticks = elapsed();
    anchor = realNow();
  };
  const next = (): Timer | undefined => {
    let first: Timer | undefined;
    for (const timer of timers.values()) if (first === undefined || timer.due < first.due) first = timer;
    return first;
  };
  const fire = (timer: Timer, jumped = false): void => {
    const interval = timer.interval;
    if (interval === undefined) {
      timers.delete(timer.id);
    } else {
      if (jumped || ticks > timer.due) {
        interval.origin = ticks;
        interval.count = 0;
      }
      interval.count += 1;
      const due = interval.origin + interval.count * interval.delay;
      if (due > ticks) {
        timer.due = due;
      } else {
        timer.due = ticks + 1;
        interval.origin = timer.due;
        interval.count = 0;
      }
    }
    timer.fire();
  };
  const arm = (): void => {
    builtins.clearTimeout(wake);
    wake = undefined;
    if (paused || advancing || draining) return;
    const first = next();
    if (first === undefined) return;
    wake = builtins.setTimeout(() => {
      wake = undefined;
      pin();
      drain(ticks);
    }, Math.max(0, Math.ceil(first.due - elapsed())));
  };
  const drain = (until: number): void => {
    pin();
    const timer = paused || advancing ? undefined : next();
    if (timer === undefined || timer.due > until) {
      draining = false;
      arm();
      return;
    }
    draining = true;
    try {
      fire(timer);
    } finally {
      postTask(() => drain(until));
    }
  };
  const schedule = (callback: () => void, delay: number, recurring = false, at = elapsed()): number => {
    const id = nextId++;
    let ms = Number.isFinite(delay) ? Math.max(0, delay) : 0;
    if (ms > 2_147_483_647) ms = 1;
    const due = at + (ms || (advancing || draining ? 1 : 0));
    const interval = recurring ? { delay: ms || 1, origin: ms === 0 ? due : at, count: ms === 0 ? 0 : 1 } : undefined;
    timers.set(id, { id, due, interval, fire: callback });
    arm();
    return id;
  };
  const scheduleFrame = (callback: () => void): number => {
    const at = elapsed();
    return schedule(callback, 16 - at % 16, false, at);
  };
  const clear = (handle?: unknown): void => {
    if (handle === undefined) return;
    const id = Number(handle);
    if (timers.delete(id)) arm();
    else if (id < 1_000_000_000) builtins.clearTimeout(id);
  };

  const advance = async (span: number, jump: boolean): Promise<void> => {
    pin();
    advancing = true;
    arm();
    const end = Math.ceil(ticks + span);
    const failures: unknown[] = [];
    try {
      if (jump) {
        for (const timer of timers.values()) {
          if (timer.due < end) timer.due = end;
        }
        ticks = end;
      }
      for (;;) {
        const timer = next();
        if (timer === undefined || timer.due > end) break;
        ticks = Math.max(ticks, timer.due);
        try {
          fire(timer, jump);
        } catch (cause) {
          if (failures.length === 0) failures.push(cause);
        }
        await new Promise<void>((resolve) => postTask(resolve));
      }
    } finally {
      ticks = end;
      anchor = realNow();
      advancing = false;
      arm();
    }
    if (failures.length !== 0) throw failures[0];
  };

  const shiftTimers = (ms: number): void => {
    for (const timer of timers.values()) {
      timer.due += ms;
      if (timer.interval !== undefined) timer.interval.origin += ms;
    }
  };

  const controller: Controller = {
    now,
    running: () => !paused,
    countTimers: () => timers.size,
    install(ms) {
      if (timeOrigin === undefined) {
        pin();
        shiftTimers(-ticks);
        ticks = 0;
        fixed = undefined;
        origin = ms;
        timeOrigin = ms;
      } else {
        controller.setSystemTime(ms);
      }
      controller.resume();
      arm();
    },
    fastForward: (ms) => advance(Math.trunc(ms), true),
    runFor: (ms) => advance(ms, false),
    pauseAt(ms) {
      pin();
      const current = now();
      if (ms < current) throw new Error("the time is before the clock's current time");
      paused = true;
      origin = current - Math.floor(ticks);
      timeOrigin ??= current;
      return advance(ms - current, true);
    },
    resume() {
      if (!paused) return;
      anchor = realNow();
      paused = false;
      arm();
    },
    setFixedTime(ms) {
      fixed = ms;
      timeOrigin ??= ms;
    },
    setSystemTime(ms) {
      fixed = undefined;
      origin = ms - Math.floor(elapsed());
      timeOrigin ??= ms;
    },
    shift(ms) {
      ticks += ms;
      shiftTimers(ms);
      arm();
    },
  };
  Reflect.set(globalThis, '__pwClock', { builtins, controller });
  window.Date = new Proxy(NativeDate, {
    apply: () => new NativeDate(now()).toString(),
    construct: (target, args, constructor): object => Reflect.construct(target, args.length === 0 ? [now()] : args, constructor) as Date,
    get: (target, key, receiver): unknown => {
      const value: unknown = Reflect.get(target, key, receiver);
      return key === 'now' && value === nativeDateNow ? now : value;
    },
  });
  Object.defineProperties(performance, {
    now: { value: elapsed, writable: true, configurable: true },
    timeOrigin: { get: () => timeOrigin ?? 0, configurable: true },
  });
  if (typeof Event === 'function') {
    const eventTimeStamp = Symbol('e2eEventTimeStamp');
    Object.defineProperty(Event.prototype, 'timeStamp', {
      get() {
        let stamp = Reflect.get(this, eventTimeStamp) as number | undefined;
        if (stamp === undefined) {
          stamp = elapsed();
          Reflect.set(this, eventTimeStamp, stamp);
        }
        return stamp;
      },
      configurable: true,
    });
  }
  if (typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function') {
    const proto = Intl.DateTimeFormat.prototype as Intl.DateTimeFormat;
    const nativeFormat: ((this: Intl.DateTimeFormat) => Intl.DateTimeFormat['format']) | undefined = Object.getOwnPropertyDescriptor(proto, 'format')?.get;
    const nativeFormatToParts = proto.formatToParts;
    if (nativeFormat !== undefined) {
      Object.defineProperty(proto, 'format', {
        get(this: Intl.DateTimeFormat) {
          const fmt = nativeFormat.call(this);
          return (date?: Date | number) => fmt(date === undefined ? now() : date);
        },
        configurable: true,
      });
    }
    if (typeof nativeFormatToParts === 'function') {
      Object.defineProperty(proto, 'formatToParts', {
        value(this: Intl.DateTimeFormat, date?: Date | number) {
          return nativeFormatToParts.call(this, date === undefined ? now() : date);
        },
        writable: true,
        configurable: true,
      });
    }
  }
  if (typeof AbortSignal === 'function' && typeof AbortController === 'function') {
    Object.defineProperty(AbortSignal, 'timeout', {
      value(ms: unknown) {
        const timeoutController = new AbortController();
        schedule(() => timeoutController.abort(new DOMException('signal timed out', 'TimeoutError')), Number(ms));
        return timeoutController.signal;
      },
      writable: true,
      configurable: true,
    });
  }
  const nativeTemporal = Reflect.get(globalThis, 'Temporal') as
    | {
        readonly Now: {
          timeZoneId(): string;
          instant(): unknown;
          zonedDateTimeISO(timeZone?: string): unknown;
          plainDateTimeISO(timeZone?: string): unknown;
          plainDateISO(timeZone?: string): unknown;
          plainTimeISO(timeZone?: string): unknown;
        };
        readonly Instant: {
          fromEpochMilliseconds(ms: number): {
            toZonedDateTimeISO(timeZone: string): {
              toPlainDateTime(): unknown;
              toPlainDate(): unknown;
              toPlainTime(): unknown;
            };
          };
        };
      }
    | undefined;
  if (nativeTemporal !== undefined) {
    const nativeNow = nativeTemporal.Now;
    const instant = () => nativeTemporal.Instant.fromEpochMilliseconds(Math.trunc(now()));
    const zonedDateTimeISO = (timeZone?: string) => instant().toZonedDateTimeISO(timeZone ?? nativeNow.timeZoneId());
    const overrides = {
      instant,
      zonedDateTimeISO,
      plainDateTimeISO: (timeZone?: string) => zonedDateTimeISO(timeZone).toPlainDateTime(),
      plainDateISO: (timeZone?: string) => zonedDateTimeISO(timeZone).toPlainDate(),
      plainTimeISO: (timeZone?: string) => zonedDateTimeISO(timeZone).toPlainTime(),
    };
    for (const [key, value] of Object.entries(overrides)) {
      Object.defineProperty(nativeNow, key, { value, writable: true, enumerable: false, configurable: true });
    }
  }
  const callbackOf = (handler: unknown, args: unknown[]): (() => void) =>
    typeof handler === 'function' ? () => { Reflect.apply(handler, window, args); } : () => { window.eval(String(handler)); };
  const page: Window = window;
  page.setTimeout = (handler, delay: unknown = 0, ...args) => schedule(callbackOf(handler, args), Number(delay));
  page.setInterval = (handler, delay: unknown = 0, ...args) => schedule(callbackOf(handler, args), Number(delay), true);
  page.clearTimeout = clear;
  page.clearInterval = clear;
  window.requestAnimationFrame = (callback) => scheduleFrame(() => callback(elapsed()));
  window.cancelAnimationFrame = (id) => {
    if (id < 1_000_000_000) builtins.cancelAnimationFrame(id);
    else clear(id);
  };
  window.requestIdleCallback = (callback, options) => {
    const wait = timers.size === 0 ? 0 : 50;
    const timeout = options?.timeout !== undefined && options.timeout > 0 ? options.timeout : Infinity;
    return schedule(() => {
      callback({ didTimeout: false, timeRemaining: () => 0 });
    }, Math.min(wait, timeout));
  };
  window.cancelIdleCallback = clear;
  if (frameChannel !== undefined) {
    try {
      const clockPerformance = performance;
      const { apply, getPrototypeOf } = Reflect;
      const { addEventListener, dispatchEvent } = EventTarget.prototype;
      const pagePrototype: Event | undefined = Event?.prototype;
      const pagePreventDefault = pagePrototype?.preventDefault;
      let pendingFrame: number | undefined;
      const listen = (kind: string, listener: (event: Event) => void): void => {
        apply(addEventListener, clockPerformance, [`${frameChannel}:${kind}`, listener]);
      };
      listen('frame', (event) => {
        if (!controller.running()) return;
        const nativePrototype = getPrototypeOf(event) as Event;
        const captured = nativePrototype === pagePrototype;
        const NativeEvent = captured ? Event : nativePrototype.constructor as typeof Event;
        apply(captured ? pagePreventDefault : nativePrototype.preventDefault, event, []);
        pendingFrame ??= scheduleFrame(() => {
          pendingFrame = undefined;
          apply(dispatchEvent, clockPerformance, [new NativeEvent(`${frameChannel}:framed`)]);
        });
      });
      listen('cancel', () => {
        clear(pendingFrame);
        pendingFrame = undefined;
      });
    } catch {
    }
  }
  if (call !== undefined) return call.method === 'resume' ? controller.resume() : controller[call.method](call.ms);
}
