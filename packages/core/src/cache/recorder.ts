import { canVerify, readChecks, type ReplayCheck } from './checks.ts';
import { describeAction, type DescribedAction, type PlacedPoint, type RecordableAction } from '../agent/actions.ts';
import type { RedactedNode } from '../agent/observation.ts';
import type { ViewportPoint } from '../engine/surface.ts';
import type { JsonValue } from '../types.ts';
import { callDigest } from './identity.ts';
import { isRelocatableDescriptor } from './relocate.ts';
import {
  MAX_TRACE_ACTIONS,
  MAX_TRACE_DESCRIPTOR_CHARS,
  MAX_TRACE_INPUT_CHARS,
  MAX_TRACE_SUMMARY_CHARS,
  isNodeAction,
  type ActionTrace,
  type DerivedReason,
  type RecordedAction,
  type RecordedModel,
  type TraceKeyContext,
  type TracePointEnd,
  type TraceProvenance,
  type TraceTargetDescriptor,
} from './trace.ts';
import { readRecordedModel } from './trace-fields.ts';
import { canonicalDigest } from '../internal/ids.ts';
import { bound } from '../internal/text.ts';

const DERIVED_GAP_SUMMARY = 'tool type (run-time value)';

export interface TraceRecorderOptions {
  readonly redact: (text: string) => string;
  readonly maxActions?: number;
}

export type CompletedToolCall = {
  readonly tool: string;
  readonly input: JsonValue;
  readonly output: JsonValue;
};

export class TraceRecorder {
  private readonly actions: RecordedAction[] = [];
  private incomplete = false;
  private readonly redact: (text: string) => string;
  private readonly maxActions: number;

  constructor(options: TraceRecorderOptions) {
    this.redact = options.redact;
    this.maxActions = Math.min(options.maxActions ?? MAX_TRACE_ACTIONS, MAX_TRACE_ACTIONS);
  }

  get replayable(): boolean {
    return !this.incomplete;
  }

  canVerify(checks: readonly ReplayCheck[]): boolean {
    return this.incomplete || this.endsAtGap || canVerify(checks, this.actions);
  }

  get recordedCount(): number {
    return this.actions.length;
  }

  private get endsAtGap(): boolean {
    return this.actions.at(-1)?.name === 'tool';
  }

  record(action: RecordableAction, path?: string, alertDigest?: string): void {
    if (!this.endsAtGap) {
      const described = describeAction(action, this.redact);
      if (described.unsafeTarget === true) this.incomplete = true;
      const recorded = this.toRecorded(action, described);
      const onPath = this.anchorPath(path);
      this.push({ ...recorded, ...(onPath !== undefined && { onPath }), ...(alertDigest && { alertDigest }) });
    }
  }

  recordGap(toolName: string, derived?: DerivedReason): void {
    this.push({ name: 'tool', summary: toolSummary(toolName, this.redact), ...(derived === undefined ? {} : { derived }) });
  }

  recordToolCall(toolName: string, completed?: CompletedToolCall, derived?: DerivedReason): void {
    if (completed === undefined) {
      this.recordGap(toolName, derived);
      return;
    }
    this.push({ name: 'callTool', summary: toolSummary(toolName, this.redact), tool: completed.tool, input: completed.input, outputDigest: canonicalDigest(completed.output) });
  }

  recordDerivedGap(reason: DerivedReason): void {
    this.push({ name: 'tool', summary: DERIVED_GAP_SUMMARY, derived: reason });
  }

  gapFrom(index: number, reason: DerivedReason): void {
    if (this.incomplete || index < 0 || index >= this.actions.length) return;
    if (this.actions[index]?.name === 'tool') return;
    this.actions.length = index;
    this.recordDerivedGap(reason);
  }

  finalize(conclusion: {
    readonly executor: { readonly name: string; readonly version?: string };
    readonly recordedFor: TraceProvenance;
    readonly recordedBy?: RecordedModel;
    readonly summary: string;
    readonly startPath?: string;
    readonly endPath?: string;
    readonly verify?: readonly ReplayCheck[];
    readonly keyedBy?: TraceKeyContext;
  }): ActionTrace | undefined {
    const startPath = this.anchorPath(conclusion.startPath);
    const endPath = this.endsAtGap ? undefined : this.anchorPath(conclusion.endPath);
    if (this.incomplete || this.actions.length === 0) return undefined;
    const source = conclusion.recordedBy;
    const recordedBy = source === undefined ? undefined : readRecordedModel({ provider: this.redact(source.provider), model: this.redact(source.model) }, MAX_TRACE_DESCRIPTOR_CHARS);
    const calledTool = this.actions.some((action) => action.name === 'callTool' || action.name === 'tool');
    const summary = calledTool ? '' : bound(this.redact(conclusion.summary), MAX_TRACE_SUMMARY_CHARS);
    const verify = this.endsAtGap ? [] : readChecks(conclusion.verify);
    if (!verify || !this.canVerify(verify)) return undefined;
    if (verify.some((check) => Object.values({ ...check }).some((value) => this.redact(value) !== value))) return undefined;
    return {
      actions: [...this.actions],
      executor: {
        name: conclusion.executor.name,
        ...(conclusion.executor.version === undefined ? {} : { version: conclusion.executor.version }),
      },
      recordedFor: recordedProvenance(conclusion.recordedFor, this.redact),
      ...(recordedBy === undefined ? {} : { recordedBy }),
      summary: summary.trim() === '' ? 'step passed' : summary,
      ...(startPath === undefined ? {} : { startPath }),
      ...(endPath === undefined ? {} : { endPath }),
      verify,
      ...(conclusion.keyedBy === undefined ? {} : { keyedBy: conclusion.keyedBy }),
    };
  }

  private anchorPath(value: string | undefined): string | undefined {
    return value === undefined || value === '' ? undefined : this.verbatim(value);
  }

  private toRecorded(action: RecordableAction, described: DescribedAction): RecordedAction {
    const { target, destination, summary } = described;
    const require = (descriptor: TraceTargetDescriptor | undefined): TraceTargetDescriptor => {
      if (descriptor !== undefined && isRelocatableDescriptor(descriptor)) return descriptor;
      this.incomplete = true;
      return descriptor ?? { role: 'unknown' };
    };
    const requireTarget = (): TraceTargetDescriptor => require(target);
    if (isNodeAction(action)) {
      const recorded: RecordedAction = { name: action.name, summary, target: requireTarget() };
      if ('modifiers' in action && action.modifiers !== undefined) return { ...recorded, modifiers: [...action.modifiers] };
      return recorded;
    }
    switch (action.name) {
      case 'check':
        return { name: 'check', summary, target: requireTarget(), checked: action.checked };
      case 'upload':
        return { name: 'upload', summary, target: requireTarget(), paths: action.paths.map((path) => this.verbatim(path)) };
      case 'drag':
        return { name: 'drag', summary, target: requireTarget(), destination: require(destination) };
      case 'back':
        return { name: 'back', summary };
      case 'resize':
        return { name: 'resize', summary, size: { width: action.size.width, height: action.size.height } };
      case 'switchTab':
        return { name: 'switchTab', summary, tab: action.tab };
      case 'closeTab':
        return { name: 'closeTab', summary, tab: action.tab };
      case 'type':
        return {
          name: 'type', summary, target: requireTarget(),
          value: action.source.kind === 'literal' ? this.verbatim(action.source.value) : { param: this.verbatim(action.source.pointer) },
        };
      case 'typeSecret':
        return { name: 'typeSecret', summary, target: requireTarget(), secret: action.secret };
      case 'press':
        return { name: 'press', summary, target: requireTarget(), key: this.verbatim(action.key) };
      case 'select':
        return { name: 'select', summary, target: requireTarget(), value: this.verbatim(action.value) };
      case 'scroll':
        return { name: 'scroll', summary, direction: action.direction, ...(action.node === undefined ? {} : { target: requireTarget() }) };
      case 'scrollUntil':
        return {
          name: 'scrollUntil',
          summary,
          text: this.verbatim(action.text),
          direction: action.direction,
          ...(action.node === undefined ? {} : { target: requireTarget() }),
        };
      case 'navigate':
        return { name: 'navigate', summary, url: this.verbatim(action.url) };
      case 'typeText':
        return { name: 'typeText', summary, value: this.verbatim(action.value), replace: action.replace };
      case 'pressKey':
        return { name: 'pressKey', summary, key: this.verbatim(action.key) };
      case 'dismissKeyboard':
        return { name: 'dismissKeyboard', summary };
      case 'tapAt':
      case 'hoverAt': {
        const within = withinOf(target, action.under, action.point);
        return {
          name: action.name,
          summary,
          point: action.point,
          viewport: { width: action.viewport.width, height: action.viewport.height },
          ...(within === undefined ? {} : { within }),
        };
      }
      case 'swipeAt': {
        const within = withinOf(target, action.from.under, action.from.point);
        return {
          name: 'swipeAt',
          summary,
          from: { point: action.from.point, ...(within === undefined ? {} : { within }) },
          to: { point: action.to.point },
          viewport: { width: action.viewport.width, height: action.viewport.height },
        };
      }
      case 'dragAt': {
        const end = (descriptor: TraceTargetDescriptor | undefined, placed: PlacedPoint): TracePointEnd => {
          const within = withinOf(descriptor, placed.under, placed.point);
          return { point: placed.point, ...(within === undefined ? {} : { within }) };
        };
        return {
          name: 'dragAt',
          summary,
          from: end(target, action.from),
          to: end(destination, action.to),
          viewport: { width: action.viewport.width, height: action.viewport.height },
        };
      }
    }
  }

  private verbatim(value: string): string {
    const redacted = this.redact(value);
    if (redacted === value && value.length <= MAX_TRACE_INPUT_CHARS) return value;
    this.incomplete = true;
    return bound(redacted, MAX_TRACE_INPUT_CHARS);
  }

  private push(action: RecordedAction): void {
    if (this.endsAtGap) return;
    const steps = this.actions.filter((recorded) => recorded.name !== 'callTool').length;
    if (this.actions.length >= MAX_TRACE_ACTIONS || (action.name !== 'callTool' && steps >= this.maxActions)) {
      this.incomplete = true;
      return;
    }
    this.actions.push(action);
  }
}

function toolSummary(toolName: string, redact: (text: string) => string): string {
  return bound(`tool ${redact(toolName)}`, MAX_TRACE_SUMMARY_CHARS);
}

function withinOf(
  target: TraceTargetDescriptor | undefined,
  under: RedactedNode | undefined,
  point: ViewportPoint,
): TracePointEnd['within'] {
  const box = under?.rect;
  if (target === undefined || !isRelocatableDescriptor(target)) return undefined;
  if (box === undefined || box.width <= 0 || box.height <= 0) return undefined;
  return { target, fx: fraction((point.x - box.x) / box.width), fy: fraction((point.y - box.y) / box.height) };
}

function fraction(value: number): number {
  return Math.round(Math.min(1, Math.max(0, value)) * 10_000) / 10_000;
}

export function recordedProvenance(provenance: TraceProvenance, redact: (text: string) => string): TraceProvenance {
  const testId = redact(provenance.testId);
  const targetId = redact(provenance.targetId);
  const agent = provenance.agent === undefined ? undefined : redact(provenance.agent);
  const actor = provenance.actor === undefined ? undefined : redact(provenance.actor);
  const digest = callDigest({ ...provenance, testId, targetId, ...(agent === undefined ? {} : { agent }), ...(actor === undefined ? {} : { actor }) });
  return {
    testId: bound(testId, MAX_TRACE_DESCRIPTOR_CHARS),
    targetId: bound(targetId, MAX_TRACE_DESCRIPTOR_CHARS),
    instructionDigest: provenance.instructionDigest,
    ...(provenance.paramsDigest === undefined ? {} : { paramsDigest: provenance.paramsDigest }),
    ...(provenance.callIndex === undefined ? {} : { callIndex: provenance.callIndex }),
    ...(agent === undefined ? {} : { agent: bound(agent, MAX_TRACE_DESCRIPTOR_CHARS) }),
    ...(actor === undefined ? {} : { actor: bound(actor, MAX_TRACE_DESCRIPTOR_CHARS) }),
    ...(digest === undefined ? {} : { callDigest: digest }),
  };
}
