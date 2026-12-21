import { withinKey } from '../agent/actions.ts';
import { hasWord } from '../agent/derived.ts';
import type { RedactedNode } from '../agent/observation.ts';
import { isReadonlyArray } from '../internal/objects.ts';
import { collapseText, normalizeText } from '../internal/text.ts';
import type { JsonValue } from '../types.ts';
import { each, MAX_BOUND_GONE_ANCHORS, MAX_TRACE_DESCRIPTOR_CHARS, type ActionTrace, type TraceTargetDescriptor } from './trace.ts';

export interface ParamTemplate {
  readonly pointer: string;
  readonly value: string;
}

export function paramPointer(parent: string, key: string | number): string {
  return `${parent}/${typeof key === 'number' ? key : key.replaceAll('~', '~0').replaceAll('/', '~1')}`;
}

const PLACEHOLDER_PREFIX = '{{param:';
const PLACEHOLDER = /\{\{param:(.*?)\}\}/gsu;

type Encoding = 'uri' | 'form' | 'slug' | 'flat';

const ENCODERS: Readonly<Record<Encoding, (value: string) => string>> = {
  uri: (value) => encodeURIComponent(value),
  form: (value) => new URLSearchParams([['v', value]]).toString().slice(2),
  slug: (value) =>
    value
      .toLowerCase()
      .replaceAll(/[^\p{L}\p{N}]+/gu, '-')
      .replaceAll(/^-+|-+$/g, ''),
  flat: normalizeText,
};

function encode(encoding: Encoding, value: string): string | undefined {
  try {
    return ENCODERS[encoding](value);
  } catch {
    return undefined;
  }
}

function placeholder(pointer: string, encoding?: Encoding): string {
  return `${PLACEHOLDER_PREFIX}${spellPointer(pointer)}${encoding === undefined ? '' : `|${encoding}`}}}`;
}

function spellPointer(pointer: string): string {
  return pointer.replaceAll('|', '~2').replaceAll(/\}(?=\}|$)/gu, '~3');
}

function readPointer(spelled: string): string {
  return spelled.replaceAll('~2', '|').replaceAll('~3', '}');
}

function parsePlaceholder(inner: string): { readonly pointer: string; readonly encoding: Encoding | undefined } | undefined {
  const bar = inner.lastIndexOf('|');
  if (bar === -1) return { pointer: readPointer(inner), encoding: undefined };
  const encoding = inner.slice(bar + 1);
  return Object.hasOwn(ENCODERS, encoding) ? { pointer: readPointer(inner.slice(0, bar)), encoding: encoding as Encoding } : undefined;
}

interface Spelling {
  readonly text: string;
  readonly placeholder: string;
  readonly pointer: string;
}

function spellings(templates: readonly ParamTemplate[]): readonly Spelling[] {
  const out: Spelling[] = [];
  for (const template of templates) {
    const seen = new Set<string>([template.value]);
    out.push({ text: template.value, placeholder: placeholder(template.pointer), pointer: template.pointer });
    for (const encoding of Object.keys(ENCODERS) as Encoding[]) {
      const text = encode(encoding, template.value);
      if (text === undefined || text === '' || seen.has(text)) continue;
      seen.add(text);
      out.push({ text, placeholder: placeholder(template.pointer, encoding), pointer: template.pointer });
    }
  }
  return out.toSorted((a, b) => b.text.length - a.text.length || a.pointer.localeCompare(b.pointer) || a.placeholder.localeCompare(b.placeholder));
}

export function templateParams(
  params: Readonly<Record<string, JsonValue>> | undefined,
  templates: readonly ParamTemplate[],
): Readonly<Record<string, JsonValue>> {
  const pointers = new Set(templates.map((template) => template.pointer));
  const walk = (value: JsonValue, pointer: string): JsonValue => {
    if (pointers.has(pointer)) return placeholder(`fill:${pointer}`);
    if (value === null || typeof value !== 'object') return value;
    if (isReadonlyArray(value)) return value.map((item, index) => walk(item, paramPointer(pointer, index)));
    return walkObject(value, pointer);
  };
  const walkObject = (value: Readonly<Record<string, JsonValue>>, pointer: string): Readonly<Record<string, JsonValue>> =>
    Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item, paramPointer(pointer, key))]));
  return walkObject(params ?? {}, '');
}

function spellingsDistinct(templates: readonly ParamTemplate[]): boolean {
  const owners = new Map<string, string>();
  for (const spelling of spellings(templates)) {
    const owner = owners.get(spelling.text);
    if (owner !== undefined && owner !== spelling.pointer) return false;
    owners.set(spelling.text, spelling.pointer);
  }
  return true;
}

function literalLeaves(params: Readonly<Record<string, JsonValue>> | undefined, templates: readonly ParamTemplate[]): ParamTemplate[] {
  const pointers = new Set(templates.map((template) => template.pointer));
  const out: ParamTemplate[] = [];
  const walk = (value: JsonValue, pointer: string): void => {
    if (pointers.has(pointer)) return;
    if (value === null) return;
    if (typeof value !== 'object') {
      out.push({ pointer, value: String(value) });
    } else if (isReadonlyArray(value)) {
      value.forEach((item, index) => walk(item, paramPointer(pointer, index)));
    } else {
      for (const [key, item] of Object.entries(value)) walk(item, paramPointer(pointer, key));
    }
  };
  walk(params ?? {}, '');
  return out;
}

export function templatesCollide(params: Readonly<Record<string, JsonValue>> | undefined, templates: readonly ParamTemplate[]): boolean {
  if (templates.length === 0) return false;
  if (!spellingsDistinct(templates)) return true;
  const marked = spellings(templates);
  const literal = spellings(literalLeaves(params, templates));
  return literal.some((plain) => marked.some((slot) => plain.text.includes(slot.text)));
}

type Segment = { readonly literal: boolean; readonly text: string };

function templateSegments(text: string, forms: readonly Spelling[]): Segment[] {
  let segments: Segment[] = [{ literal: true, text }];
  for (const spelling of forms) {
    const next: Segment[] = [];
    for (const segment of segments) {
      if (!segment.literal || !segment.text.includes(spelling.text)) {
        next.push(segment);
        continue;
      }
      const parts = segment.text.split(spelling.text);
      parts.forEach((part, index) => {
        if (part !== '') next.push({ literal: true, text: part });
        if (index < parts.length - 1) next.push({ literal: false, text: spelling.placeholder });
      });
    }
    segments = next;
  }
  return segments;
}

export function maskOutsideInputs(templates: readonly ParamTemplate[], mask: (text: string) => string): (text: string) => string {
  const forms = spellings(templates);
  return (text) => JSON.stringify(templateSegments(text, forms).map((part) => part.literal ? mask(part.text) : [part.text]));
}

export function templateText(text: string, templates: readonly ParamTemplate[]): string {
  return templateSegments(text, spellings(templates)).map((segment) => segment.text).join('');
}

export function expandText(text: string, values: ReadonlyMap<string, string>): string | undefined {
  let missing = false;
  const expanded = text.replace(PLACEHOLDER, (_match, inner: string) => {
    const parsed = parsePlaceholder(inner);
    const value = parsed === undefined ? undefined : values.get(parsed.pointer);
    if (parsed === undefined || value === undefined) {
      missing = true;
      return '';
    }
    const filled = parsed.encoding === undefined ? value : encode(parsed.encoding, value);
    if (filled === undefined) {
      missing = true;
      return '';
    }
    return filled;
  });
  return missing ? undefined : expanded;
}

interface StepInputs {
  readonly templates: readonly ParamTemplate[];
  readonly instruction: string;
  readonly params: Readonly<Record<string, JsonValue>> | undefined;
}

function hasSafeBindings(trace: ActionTrace, { templates, params, instruction }: StepInputs): boolean {
  if (templates.length === 0) return !trace.actions.some((action) => action.name === 'type' && typeof action.value !== 'string');
  if (templates.length > trace.actions.length || templatesCollide(params, templates)) return false;

  const inputs = new Set(templates.map(({ pointer }) => pointer));
  const used = new Set<string>();
  const literals = new Set(literalLeaves(params, templates).map(({ value }) => value));
  const prose = instruction.replaceAll(/\{[^{}]*\}/gu, ' ').toLowerCase();
  const namedInStep = (text: string) => text !== '' && (literals.has(text) || hasWord(prose, text.toLowerCase()));
  const marked = spellings(templates).map(({ text }) => text.toLowerCase());
  for (const action of trace.actions) {
    if (action.name !== 'type' && action.name !== 'typeSecret' && action.name !== 'select' && action.name !== 'tap') return false;
    const { target } = action;
    if (target.position !== undefined || target.twinsWithoutTestId) return false;
    if (target.within !== undefined && (target.within.endsWith('…') || !namedInStep(target.within))) return false;
    const { role: _role, ...identity } = target;
    if (Object.values(identity).some((field) => typeof field === 'string' && marked.some((text) => field.toLowerCase().includes(text)))) return false;
    if (action.name === 'type') {
      if (typeof action.value === 'string') {
        if (!literals.has(action.value)) return false;
      } else {
        if (!inputs.has(action.value.param)) return false;
        used.add(action.value.param);
      }
    }
    if (action.name === 'select' && !namedInStep(action.value)) return false;
    if (action.name === 'tap' && (action !== trace.actions.at(-1) || target.role !== 'button' || !namedInStep(target.name ?? ''))) return false;
  }
  return inputs.size === used.size;
}

export function inputMatcher(templates: readonly ParamTemplate[]): (text: string | undefined) => boolean {
  const fold = (text: string) => text.normalize('NFC').toLowerCase();
  const variants = spellings(templates).map(({ text }) => fold(text));
  return (text) => {
    if (text === undefined) return false;
    const literal = fold(text);
    return variants.some((form) => literal.includes(form));
  };
}

function sameField(target: TraceTargetDescriptor, anchor: TraceTargetDescriptor): boolean {
  return target.within === anchor.within && target.role === anchor.role && target.name === anchor.name &&
    target.testId === anchor.testId && target.placeholder === anchor.placeholder;
}

function fieldAction(trace: ActionTrace, anchor: TraceTargetDescriptor, opposite: readonly TraceTargetDescriptor[] | undefined) {
  if (anchor.role === 'option') {
    const selected = (option: TraceTargetDescriptor) => option.states?.includes('selected') === true;
    const changed = opposite?.some((other) => sameField(other, anchor) && selected(other) !== selected(anchor));
    return trace.actions.findLast((action) => action.name === 'select' && (changed || action.value === (anchor.name ?? anchor.text)));
  }
  return trace.actions.findLast((action) => (action.name === 'type' || action.name === 'select') && sameField(action.target, anchor));
}

type MapEvidence = (text: string, kind: 'path' | 'anchor' | 'within') => string | undefined;

function mapGone(trace: ActionTrace, map: MapEvidence, recordingInputs?: readonly ParamTemplate[]): TraceTargetDescriptor[] | undefined {
  const goneAnchors: TraceTargetDescriptor[] = [];
  for (const anchor of trace.goneAnchors ?? []) {
    if (fieldAction(trace, anchor, trace.endAnchors)?.name === 'select') {
      goneAnchors.push(anchor);
      continue;
    }
    const result = { ...anchor };
    let changed = false;
    for (const field of ['name', 'text', 'value', 'within', 'testId', 'placeholder'] as const) {
      const text = anchor[field];
      if (text === undefined) continue;
      const mapped = recordingInputs === undefined
        ? map(text, field === 'within' ? 'within' : 'anchor')
        : templateText(text, recordingInputs);
      if (mapped === undefined || mapped.length > MAX_TRACE_DESCRIPTOR_CHARS) return undefined;
      if (mapped === text) continue;
      result[field] = mapped;
      changed = true;
    }
    const keepLiteralToo = recordingInputs !== undefined && changed;
    if (keepLiteralToo) goneAnchors.push(anchor);
    goneAnchors.push(result);
  }
  return goneAnchors.length <= MAX_BOUND_GONE_ANCHORS ? goneAnchors : undefined;
}

function mapResult(
  trace: ActionTrace,
  map: MapEvidence,
  mapFill: (text: string, pointer: string) => string | undefined,
  recordingInputs?: readonly ParamTemplate[],
): ActionTrace | undefined {
  const endPath = trace.endPath === undefined ? undefined : map(trace.endPath, 'path');
  if (trace.endPath !== undefined && endPath === undefined) return undefined;
  const endAnchors = each(trace.endAnchors ?? [], (anchor) => {
    const result = { ...anchor };
    if (anchor.within !== undefined) {
      const within = map(anchor.within, 'within');
      if (within === undefined) return undefined;
      result.within = within;
    }
    const action = fieldAction(trace, anchor, trace.goneAnchors);
    if (action?.name === 'select') return result;
    if (anchor.value !== undefined) {
      const value = action?.name === 'type' && typeof action.value !== 'string'
        ? mapFill(anchor.value, action.value.param)
        : map(anchor.value, 'anchor');
      if (value === undefined) return undefined;
      result.value = value;
    }
    for (const field of ['name', 'text'] as const) {
      const text = anchor[field];
      if (text === undefined) continue;
      const mapped = map(text, 'anchor');
      if (mapped === undefined) return undefined;
      result[field] = mapped;
    }
    return result;
  });
  if (endAnchors === undefined) return undefined;

  const goneAnchors = mapGone(trace, map, recordingInputs);
  if (goneAnchors === undefined) return undefined;
  return {
    ...trace,
    ...(trace.goneAnchors === undefined ? {} : { goneAnchors }),
    ...(endPath === undefined ? {} : { endPath }),
    ...(trace.endAnchors === undefined ? {} : { endAnchors }),
  };
}

export function templateTrace(trace: ActionTrace, inputs: StepInputs, start: ReadonlyMap<string, RedactedNode>): ActionTrace | undefined {
  if (JSON.stringify(trace).includes(PLACEHOLDER_PREFIX) || !hasSafeBindings(trace, inputs)) return undefined;
  const { templates, instruction } = inputs;
  if (templates.length === 0) return trace;
  const echoes = templates.filter((template) => {
    const matches = inputMatcher([template]);
    if (matches(instruction) || matches(trace.startPath)) return false;
    for (const node of start.values()) {
      if ([node.name, node.text, node.value, node.testId, node.attributes?.['placeholder']].some(matches)) return false;
    }
    return true;
  });
  const allowed = spellings(echoes);
  const mentionsInput = inputMatcher(templates);
  const evidence: MapEvidence = (text, kind) => {
    if (kind === 'path' && text === trace.startPath) return text;
    const segments = templateSegments(text, allowed);
    if (segments.some((segment) => segment.literal && mentionsInput(segment.text))) return undefined;
    return segments.map((segment) => segment.text).join('');
  };
  return mapResult(trace, evidence, (text, pointer) =>
    templates.some((input) => input.pointer === pointer && collapseText(input.value) === text) ? placeholder(pointer) : undefined,
    templates,
  );
}

export function expandTrace(trace: ActionTrace, inputs: StepInputs): ActionTrace | undefined {
  if (!hasSafeBindings(trace, inputs)) return undefined;
  if (inputs.templates.length === 0) return JSON.stringify(trace).includes(PLACEHOLDER_PREFIX) ? undefined : trace;
  const values = new Map(inputs.templates.map(({ pointer, value }) => [pointer, value]));
  const result = mapResult(trace, (text, kind) => {
    const expanded = expandText(text, values);
    if (expanded === undefined || kind === 'path') return expanded;
    const label = collapseText(expanded);
    return kind === 'within' ? withinKey(label) : label;
  }, (text, pointer) => {
    if (text !== placeholder(pointer)) return text;
    const value = values.get(pointer);
    return value === undefined ? undefined : collapseText(value);
  });
  return result === undefined || JSON.stringify(result).includes(PLACEHOLDER_PREFIX) ? undefined : result;
}
