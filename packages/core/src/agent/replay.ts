import { describePosition, relocateDescriptor, sameIdentity, type RelocationFailure } from '../cache/relocate.ts';
import { opensWithNavigate } from '../cache/decide.ts';
import type { CompletedToolCall } from '../cache/recorder.ts';
import { canonicalDigest } from '../internal/ids.ts';
import {
  isNodeAction,
  isTapActionName,
  type ActionTrace,
  type DerivedReason,
  type RecordedAction,
  type TracePointEnd,
  type TraceTargetDescriptor,
  type TraceViewport,
} from '../cache/trace.ts';
import type { SemanticNode, ViewportPoint } from '../engine/surface.ts';
import type { RedactedNode } from './observation.ts';
import { hasCause } from '../internal/errors.ts';
import { clampToViewport, containsPoint, type Box } from '../internal/geometry.ts';
import { Deadline, isOperationTimeout, POLL_INTERVAL_MS, sleep, withScopedBudget } from '../internal/time.ts';
import type { JsonValue, ScrollDirection } from '../types.ts';
import { describeTarget, DISMISS_KEYBOARD_SUMMARY } from './actions.ts';
import {
  isRuntimeHardStop,
  type ExecutorActions,
  type ExecutorTarget,
  type ReplayHandOffReason,
} from './executor.ts';
import type { SettleClock } from './observation.ts';
import { SETTLE_AFTER, type SettleMode } from './settle-policy.ts';

const RETRY_DELAYS_MS = [100, 200, 300, 400, 500] as const;

const RETRY_TIMEOUT_MS = 15_000;

export type ObservedNodes = ReadonlyMap<string, RedactedNode>;

export type ObservedScreen = {
  readonly viewport: TraceViewport;
  readonly path?: string;
} & (
  | { readonly kind: 'semantic'; readonly nodes: ObservedNodes }
  | { readonly kind: 'pixels' }
);

export type SemanticScreen = Extract<ObservedScreen, { kind: 'semantic' }>;

export interface ReplayToolCall {
  readonly name: string;
  readonly input: JsonValue;
}

export type ReplayToolResult =
  | { readonly status: 'ok'; readonly output: JsonValue }
  | { readonly status: 'gap' | 'failed'; readonly why: string };

export class ReplayGuardError extends Error {
  readonly reason: 'end-mismatch' | 'target-not-found' | 'action-failed';

  constructor(message: string, reason: ReplayGuardError['reason'] = 'end-mismatch') {
    super(message);
    this.reason = reason;
  }
}

export interface ReplayHost {
  readonly traceEligible: boolean;
  observe(mode: SettleMode, target?: TraceTargetDescriptor, clock?: SettleClock): Promise<ObservedScreen>;
  readonly settle: (mode: SettleMode) => Promise<void>;
  readonly actions: ExecutorActions;
  readonly callTool: (call: ReplayToolCall) => Promise<ReplayToolResult>;
  readonly commitReplayedTool: (call: CompletedToolCall) => void;
  readonly signal: AbortSignal;
  remainingMs(): number;
}

type ScreenHost = Pick<ReplayHost, 'traceEligible' | 'observe' | 'signal' | 'remainingMs'>;

export interface ReplayOutcome {
  readonly completed: boolean;
  readonly executed: number;
  readonly total: number;
  readonly summaries: readonly string[];
  readonly toolOutputs: ReadonlyMap<number, JsonValue>;
  readonly stopReason?: ReplayHandOffReason;
  readonly uncertainAction?: string;
  readonly stoppedMidAction?: true;
  readonly derived?: DerivedReason;
  readonly toolStop?: { readonly tool: string; readonly kind: 'changed' | 'threw' | 'uncacheable' };
  readonly stoppedAt?: ReplayStop;
}

export interface ReplayStop {
  readonly index: number;
  readonly summary: string;
  readonly why?: string;
}

type PlannedCall =
  | { readonly kind: 'gap'; readonly derived?: DerivedReason }
  | {
      readonly kind: 'targeted';
      readonly descriptor: TraceTargetDescriptor;
      readonly invoke: (target: ExecutorTarget) => Promise<void>;
    }
  | { readonly kind: 'free'; readonly invoke: () => Promise<void> }
  | { readonly kind: 'scroll'; readonly direction: ScrollDirection; readonly list?: TraceTargetDescriptor }
  | { readonly kind: 'drag'; readonly source: TraceTargetDescriptor; readonly destination: TraceTargetDescriptor }
  | { readonly kind: 'scrollUntil'; readonly text: string; readonly direction: ScrollDirection; readonly list?: TraceTargetDescriptor }
  | { readonly kind: 'point'; readonly end: TracePointEnd; readonly viewport: TraceViewport; readonly invoke: (point: ViewportPoint) => Promise<unknown> }
  | { readonly kind: 'pointSwipe'; readonly from: TracePointEnd; readonly to: ViewportPoint; readonly viewport: TraceViewport }
  | { readonly kind: 'pointDrag'; readonly from: TracePointEnd; readonly to: TracePointEnd; readonly viewport: TraceViewport };

function planCall(action: Exclude<RecordedAction, { readonly name: 'callTool' }>, actions: ExecutorActions): PlannedCall {
  if (isNodeAction(action)) {
    const { name, modifiers } = action;
    return {
      kind: 'targeted',
      descriptor: action.target,
      invoke: (t) => (isTapActionName(name) && modifiers !== undefined ? actions[name](t, { modifiers }) : actions[name](t)),
    };
  }
  switch (action.name) {
    case 'tool':
      return { kind: 'gap', ...(action.derived === undefined ? {} : { derived: action.derived }) };
    case 'check':
      return { kind: 'targeted', descriptor: action.target, invoke: (t) => actions.check(t, action.checked) };
    case 'upload':
      return { kind: 'targeted', descriptor: action.target, invoke: (t) => actions.upload(t, action.paths) };
    case 'drag':
      return { kind: 'drag', source: action.target, destination: action.destination };
    case 'back':
      return { kind: 'free', invoke: () => actions.back() };
    case 'resize':
      return { kind: 'free', invoke: () => actions.resize(action.size) };
    case 'switchTab':
      return { kind: 'free', invoke: () => actions.switchTab(action.tab + 1) };
    case 'closeTab':
      return { kind: 'free', invoke: () => actions.closeTab(action.tab + 1) };
    case 'type':
      return {
        kind: 'targeted',
        descriptor: action.target,
        invoke: async (t) => {
          if (typeof action.value === 'string') await actions.type(t, action.value);
          else await actions.typeParam(t, action.value.param);
        },
      };
    case 'typeSecret':
      return {
        kind: 'targeted',
        descriptor: action.target,
        invoke: (t) => actions.typeSecret(t, action.secret),
      };
    case 'press':
      return {
        kind: 'targeted',
        descriptor: action.target,
        invoke: (t) => actions.press(t, action.key),
      };
    case 'select':
      return {
        kind: 'targeted',
        descriptor: action.target,
        invoke: (t) => actions.select(t, action.value),
      };
    case 'scroll':
      return { kind: 'scroll', direction: action.direction, ...(action.target && { list: action.target }) };
    case 'scrollUntil':
      return { kind: 'scrollUntil', text: action.text, direction: action.direction, ...(action.target && { list: action.target }) };
    case 'navigate':
      return { kind: 'free', invoke: () => actions.navigate(action.url) };
    case 'typeText':
      return { kind: 'free', invoke: () => actions.typeText(action.value, { replace: action.replace }) };
    case 'pressKey':
      return { kind: 'free', invoke: () => actions.pressKey(action.key) };
    case 'dismissKeyboard':
      return { kind: 'free', invoke: () => actions.dismissKeyboard() };
    case 'tapAt':
    case 'hoverAt':
      return {
        kind: 'point',
        end: action,
        viewport: action.viewport,
        invoke: (point) => actions[action.name](point),
      };
    case 'swipeAt':
      return { kind: 'pointSwipe', from: action.from, to: action.to.point, viewport: action.viewport };
    case 'dragAt':
      return {
        kind: 'pointDrag',
        from: action.from,
        to: action.to,
        viewport: action.viewport,
      };
  }
}

export interface ReplayOptions {
  readonly beforeAction?: (action: RecordedAction, position: number) => void;
  readonly initial?: SemanticScreen;
}

export async function replayTrace(
  host: ReplayHost,
  trace: ActionTrace,
  options: ReplayOptions = {},
): Promise<ReplayOutcome> {
  const summaries: string[] = [];
  const toolOutputs = new Map<number, JsonValue>();
  const total = trace.actions.length;
  let current: ReplayStop | undefined;
  const stop = (stopReason: ReplayHandOffReason, why?: string): ReplayOutcome => {
    const stoppedAt = current === undefined ? undefined : { ...current, ...(why === undefined ? {} : { why }) };
    return { completed: false, executed: summaries.length, total, summaries, toolOutputs, stopReason, ...(stoppedAt === undefined ? {} : { stoppedAt }) };
  };

  let previous: RecordedAction | undefined;
  let initial = options.initial;
  const openingPath = opensWithNavigate(trace) ? undefined : trace.startPath;
  for (const [position, action] of trace.actions.entries()) {
    current = { index: position + 1, summary: action.summary };
    if (!host.traceEligible) return stop('action-failed');
    if (action.name === 'callTool') {
      if (previous !== undefined && previous === trace.actions[position - 1]) {
        try {
          const mode = SETTLE_AFTER[previous.name].look;
          await host.settle(mode);
        } catch (cause) {
          if (cause instanceof ReplayGuardError) return stop(cause.reason, cause.message);
          if (isReplayFatal(cause, host.signal)) throw cause;
          return stop('action-failed', firstLine(cause));
        }
        if (!host.traceEligible) return stop('action-failed');
      }
      initial = undefined;
      let result: ReplayToolResult;
      try {
        result = await host.callTool({ name: action.tool, input: action.input });
      } catch (cause) {
        if (isReplayFatal(cause, host.signal)) throw cause;
        return { ...stop('gap', 'tool threw'), toolStop: { tool: action.tool, kind: 'threw' } };
      }
      if (result.status !== 'ok') {
        return result.status === 'gap'
          ? { ...stop('gap', result.why), toolStop: { tool: action.tool, kind: 'uncacheable' } }
          : stop('action-failed', result.why);
      }
      const outputDigest = canonicalDigest(result.output);
      host.commitReplayedTool({ tool: action.tool, input: action.input, output: result.output });
      toolOutputs.set(position, result.output);
      summaries.push(action.summary);
      if (outputDigest !== action.outputDigest) return { ...stop('gap', 'tool output changed'), toolStop: { tool: action.tool, kind: 'changed' } };
      continue;
    }
    options.beforeAction?.(action, position);
    const onPath = action.onPath ?? (previous === undefined ? openingPath : undefined);
    const look = { ...lookBeforeAction(previous, initial), onPath };
    const planned = planCall(action, host.actions);
    if (planned.kind === 'gap') {
      return { ...stop('gap'), ...(planned.derived === undefined ? {} : { derived: planned.derived }) };
    }
    try {
      const unscoped = planned.kind === 'free' ||
        ((planned.kind === 'scroll' || planned.kind === 'scrollUntil') && !planned.list);
      if (unscoped && (position > 0 || onPath !== undefined)) await checkBeforeDispatch(host, look);
      switch (planned.kind) {
        case 'targeted': {
          const target = await relocate(host, planned.descriptor, look);
          if ('failure' in target) return stop(target.failure);
          await planned.invoke(target);
          break;
        }
        case 'free':
          await planned.invoke();
          break;
        case 'scroll':
        case 'scrollUntil': {
          const target = planned.list && await relocate(host, planned.list, look);
          if (target && 'failure' in target) return stop(target.failure);
          if (planned.kind === 'scroll') await host.actions.scroll(planned.direction, target);
          else await host.actions.scrollUntil(planned.text, planned.direction, target);
          break;
        }
        case 'drag': {
          const ends = await relocateAll(host, [{ descriptor: planned.source }, { descriptor: planned.destination }], look);
          if ('failure' in ends) return stop(ends.failure);
          await host.actions.drag(new ReplayTarget(planned.source, ends[0]!), new ReplayTarget(planned.destination, ends[1]!));
          break;
        }
        case 'point': {
          const placed = await placePoints(host, [planned.end], planned.viewport, look);
          if ('failure' in placed) return stop(placed.failure, placed.why);
          await planned.invoke(placed[0]!);
          break;
        }
        case 'pointDrag': {
          const placed = await placePoints(host, [planned.from, planned.to], planned.viewport, look);
          if ('failure' in placed) return stop(placed.failure, placed.why);
          await host.actions.dragAt(placed[0]!, placed[1]!);
          break;
        }
        case 'pointSwipe': {
          const placed = await placePoints(host, [planned.from], planned.viewport, look);
          if ('failure' in placed) return stop(placed.failure, placed.why);
          const at = placed[0]!;
          const start = planned.from.point;
          await host.actions.swipeAt(at, { x: planned.to.x + at.x - start.x, y: planned.to.y + at.y - start.y });
          break;
        }
      }
    } catch (cause) {
      const guard = guardCause(cause);
      if (guard !== undefined) {
        return { ...stop(guard.reason, guard.message), ...(guard === cause ? {} : { stoppedMidAction: true }) };
      }
      if (isReplayFatal(cause, host.signal)) throw cause;
      if (isUncertainCommit(cause)) {
        const uncertainAction = action.name === 'dismissKeyboard' ? DISMISS_KEYBOARD_SUMMARY : action.summary;
        return { ...stop('action-uncertain'), uncertainAction };
      }
      return stop('action-failed', firstLine(cause));
    }
    summaries.push(action.summary);
    previous = action;
  }
  return { completed: true, executed: summaries.length, total, summaries, toolOutputs };
}

export async function verifyEndState(
  host: ScreenHost,
  holds: (screen: SemanticScreen) => boolean | 'reject',
  timeoutMs: number,
  settle = false,
  strict = false,
): Promise<boolean> {
  const remaining = host.remainingMs();
  const reserve = strict ? 0 : Math.min(20_000, Math.floor(remaining / 2));
  const deadline = new Deadline(Math.min(timeoutMs, remaining - reserve));
  try {
    while (!deadline.expired()) {
      const present = await pollSettled(host, (screen) => holds(screen) || undefined, { kind: 'capture', settle: 'raw' }, deadline);
      if (present !== true || !host.traceEligible || deadline.expired()) return false;
      if (!settle) return true;
      const settled = await captureBefore(host, 'held-still', deadline);
      if (settled?.kind !== 'semantic' || !host.traceEligible) return false;
      const result = holds(settled);
      if (result !== false) return result === true;
      await sleep(Math.min(deadline.remaining(), RETRY_DELAYS_MS[0]), host.signal);
    }
    return false;
  } catch (cause) {
    if (isReplayFatal(cause, host.signal)) throw cause;
    return false;
  }
}

interface Found {
  readonly kind: 'found';
  readonly id: string;
  readonly node: RedactedNode;
  readonly screen: SemanticScreen;
}

type Failed = { readonly kind: 'failed'; readonly failure: RelocationFailure };

const NOT_FOUND: Failed = { kind: 'failed', failure: 'target-not-found' };

interface SoughtTarget {
  readonly descriptor: TraceTargetDescriptor;
  readonly usable?: (found: Found) => boolean;
}

function find({ descriptor, usable }: SoughtTarget, screen: SemanticScreen): Found | Failed {
  const result = relocateDescriptor(descriptor, screen.nodes);
  if (result.kind === 'failed') return result;
  const node = screen.nodes.get(result.id);
  const found = node && { ...result, node, screen };
  return found && usable?.(found) !== false ? found : NOT_FOUND;
}

async function relocateAll(host: ReplayHost, sought: readonly SoughtTarget[], look: Look): Promise<readonly Found[] | Failed> {
  let last = NOT_FOUND;
  const alertTarget = sought.length === 1 ? sought[0]?.descriptor : undefined;
  const settled = await pollSettled(host, (screen): readonly Found[] | Failed | undefined => {
    const found: Found[] = [];
    for (const target of sought) {
      const result = find(target, screen);
      if (result.kind === 'failed') {
        if (result.failure === 'target-ambiguous' && target.descriptor.position === undefined) return result;
        last = result;
        return undefined;
      }
      found.push(result);
    }
    return found;
  }, look, undefined, alertTarget);
  return settled ?? last;
}

async function relocate(host: ReplayHost, descriptor: TraceTargetDescriptor, look: Look): Promise<ReplayTarget | Failed> {
  const found = await relocateAll(host, [{ descriptor }], look);
  return 'failure' in found ? found : new ReplayTarget(descriptor, found[0]!);
}

export class ReplayTarget implements ExecutorTarget {
  readonly id: string;
  readonly #descriptor: TraceTargetDescriptor;
  readonly #original: ObservedNodes;
  readonly #observed: TraceTargetDescriptor | undefined;
  readonly #onScreen: TraceTargetDescriptor | undefined;

  constructor(descriptor: TraceTargetDescriptor, found: Pick<Found, 'id' | 'node'> & { readonly screen: Pick<SemanticScreen, 'nodes'> }, onScreen?: TraceTargetDescriptor) {
    this.id = found.id;
    this.#descriptor = descriptor;
    this.#onScreen = onScreen;
    this.#original = found.screen.nodes;
    this.#observed = describeTarget(found.node);
  }

  whileScrolling(): ReplayTarget {
    const node = this.#original.get(this.id);
    if (node === undefined || this.#observed === undefined) return this;
    const { withinTestId } = this.#descriptor;
    const position = describePosition(node, undefined, this.#original, withinTestId);
    const onScreen = {
      ...this.#observed,
      ...(withinTestId === undefined ? {} : { withinTestId }),
      ...(position === undefined ? {} : { position }),
    };
    return new ReplayTarget(this.#descriptor, { id: this.id, node, screen: { nodes: this.#original } }, onScreen);
  }

  matches(node: RedactedNode, nodes: ObservedNodes): boolean {
    return this.locate(nodes)?.ref.id === node.ref.id;
  }

  locate(nodes: ObservedNodes): RedactedNode | undefined {
    const kept = nodes.get(this.id);
    if (nodes === this.#original) return kept;
    const ids = new Set<string>();
    for (const descriptor of [this.#descriptor, this.#onScreen]) {
      const result = descriptor && relocateDescriptor(descriptor, nodes);
      if (result?.kind === 'found') ids.add(result.id);
    }
    const [id] = ids;
    if (id === undefined || ids.size > 1 || (kept !== undefined && id !== this.id)) return undefined;
    const node = nodes.get(id);
    const live = node && describeTarget(node);
    return this.#observed !== undefined && live !== undefined && sameIdentity(this.#observed, live) ? node : undefined;
  }
}

interface PlaceFailure {
  readonly failure: ReplayHandOffReason;
  readonly why?: string;
}

async function placePoints(
  host: ReplayHost,
  ends: readonly TracePointEnd[],
  viewport: TraceViewport,
  look: Look,
): Promise<readonly ViewportPoint[] | PlaceFailure> {
  const sought = ends.flatMap(({ within }) => within === undefined ? [] : [{
    descriptor: within.target,
    usable: (found: Found) => placeWithin(found, within) !== undefined,
  }]);
  const found = sought.length === 0 ? [] : await relocateAll(host, sought, look);
  if ('failure' in found) return found;
  if (sought.length < ends.length) {
    const live = (found[0]?.screen ?? await checkBeforeDispatch(host, look)).viewport;
    if (live.width !== viewport.width || live.height !== viewport.height) {
      return { failure: 'viewport-changed', why: `recorded at ${viewport.width}x${viewport.height}, the screen is ${live.width}x${live.height}` };
    }
  }
  const remaining = [...found];
  return ends.map(({ point, within }) => within === undefined ? point : placeWithin(remaining.shift()!, within)!);
}

function placeWithin({ node, screen }: Found, { fx, fy }: NonNullable<TracePointEnd['within']>): ViewportPoint | undefined {
  const box = visibleBox(node);
  if (box === undefined) return undefined;
  const at = { x: box.x + fx * box.width, y: box.y + fy * box.height };
  return containsPoint(box, clampToViewport(at, screen.viewport)) ? at : undefined;
}

function visibleBox(node: RedactedNode | undefined): Box | undefined {
  return node?.states?.hidden === true ? undefined : usableBox(node?.rect);
}

function usableBox(rect: SemanticNode['rect']): Box | undefined {
  return rect === undefined || rect.width <= 0 || rect.height <= 0 ? undefined : rect;
}

type Look = { readonly onPath?: string | undefined } & (
  | { readonly kind: 'in-hand'; readonly screen: SemanticScreen }
  | { readonly kind: 'capture'; readonly settle: SettleMode }
);

const HELD_STILL: Look = { kind: 'capture', settle: 'held-still' };

function lookBeforeAction(previous: RecordedAction | undefined, initial: SemanticScreen | undefined): Look {
  if (previous !== undefined) return { kind: 'capture', settle: SETTLE_AFTER[previous.name].look };
  return initial === undefined ? HELD_STILL : { kind: 'in-hand', screen: initial };
}

async function checkBeforeDispatch(host: ReplayHost, look: Look): Promise<SemanticScreen> {
  const screen = await pollSettled(host, (current) => current, look);
  if (!screen) throw new ReplayGuardError('incomplete screen before the next action', 'action-failed');
  return screen;
}

async function captureBefore(host: ScreenHost, mode: SettleMode, deadline: Deadline, target?: TraceTargetDescriptor) {
  const left = deadline.remaining();
  if (!left) return undefined;
  const timeout = new Error('replay capture timed out');
  try {
    const screen = await withScopedBudget(left, host.signal, () => timeout, (signal) =>
      host.observe(mode, target, { signal, remainingMs: () => deadline.remaining() }));
    return deadline.expired() ? undefined : screen;
  } catch (cause) {
    if (isReplayFatal(cause, host.signal)) throw cause;
    if (cause === timeout || (deadline.remaining() <= POLL_INTERVAL_MS && isOperationTimeout(cause))) return undefined;
    throw cause;
  }
}

async function pollSettled<T>(
  host: ScreenHost,
  probe: (screen: SemanticScreen) => T | undefined,
  look: Look,
  deadline = new Deadline(RETRY_TIMEOUT_MS),
  target?: TraceTargetDescriptor,
): Promise<T | undefined> {
  let screen = look.kind === 'in-hand' ? look.screen : await captureBefore(host, look.settle, deadline, target);
  let wrongPath = look.onPath !== undefined;
  for (let attempt = 0; screen && !deadline.expired(); attempt += 1) {
    if (screen.kind === 'pixels') throw new ReplayGuardError('the target needs a semantic screen', 'target-not-found');
    if (!host.traceEligible) throw new ReplayGuardError('incomplete screen before the next action', 'action-failed');
    wrongPath = look.onPath !== undefined && screen.path !== look.onPath;
    const answer = wrongPath ? undefined : probe(screen);
    if (answer !== undefined) return answer;
    const left = deadline.remaining();
    const delay = Math.min(left, RETRY_DELAYS_MS[attempt] ?? RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1]!);
    if (delay <= 0 || host.remainingMs() <= delay) break;
    await sleep(delay, host.signal);
    screen = await captureBefore(host, 'raw', deadline, target);
  }
  if (wrongPath) throw new ReplayGuardError('the recorded screen did not appear before the next action', 'target-not-found');
  return undefined;
}

function guardCause(cause: unknown): ReplayGuardError | undefined {
  const guards: ReplayGuardError[] = [];
  hasCause(cause, (error) => error instanceof ReplayGuardError && guards.push(error) > 0);
  return guards[0];
}

function isUncertainCommit(cause: unknown): boolean {
  return hasCause(cause, ({ code }) => code === 'ACTION_MAY_HAVE_COMMITTED');
}

function isReplayFatal(cause: unknown, signal: AbortSignal): boolean {
  return signal.aborted || isRuntimeHardStop(cause);
}

function firstLine(cause: unknown): string | undefined {
  if (!(cause instanceof Error) && typeof cause !== 'string') return undefined;
  const message = typeof cause === 'string' ? cause : cause.message;
  const line = message?.split('\n')[0]?.trim();
  return line === undefined || line === '' ? undefined : line;
}
