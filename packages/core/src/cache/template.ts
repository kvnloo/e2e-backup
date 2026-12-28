import { readChecks } from './checks.ts';
import type { RedactedNode } from '../agent/observation.ts';
import { isReadonlyArray } from '../internal/objects.ts';
import type { JsonValue } from '../types.ts';
import { each, MAX_TRACE_INPUT_CHARS, type ActionTrace } from './trace.ts';

export interface ParamTemplate {
  readonly pointer: string;
  readonly value: string;
}

export function paramPointer(parent: string, key: string | number): string {
  return `${parent}/${typeof key === 'number' ? key : key.replaceAll('~', '~0').replaceAll('/', '~1')}`;
}

const PLACEHOLDER_PREFIX = '{{param:';
const PLACEHOLDER = /\{\{param:(.*?)\}\}/gsu;

const URL_ENCODERS = {
  uri: encodeURIComponent,
  form: (value: string) => new URLSearchParams([['v', value]]).toString().slice(2),
} as const;

type UrlEncoding = keyof typeof URL_ENCODERS;

function encode(encoding: UrlEncoding, value: string): string | undefined {
  try {
    return URL_ENCODERS[encoding](value);
  } catch {
    return undefined;
  }
}

function placeholder(pointer: string, encoding?: UrlEncoding): string {
  const suffix = encoding === undefined ? '' : `|${encoding}`;
  return `${PLACEHOLDER_PREFIX}${pointer.replaceAll('|', '~2').replaceAll(/\}(?=\}|$)/gu, '~3')}${suffix}}}`;
}

type FieldKind = 'text' | 'path';

interface Spelling {
  readonly text: string;
  readonly placeholder: string;
}

function spellings({ pointer, value }: ParamTemplate, kind: FieldKind): Spelling[] {
  const out: Spelling[] = [{ text: value, placeholder: placeholder(pointer) }];
  if (kind === 'text') return out;
  for (const encoding of ['uri', 'form'] as const) {
    const text = encode(encoding, value);
    if (text !== undefined && !out.some((spelling) => spelling.text === text)) out.push({ text, placeholder: placeholder(pointer, encoding) });
  }
  return out;
}

const JOINED_BEFORE = /(?:[\p{L}\p{M}\p{N}_-]|\p{N}[.,])$/u;
const JOINED_AFTER = /^(?:[\p{L}\p{M}\p{N}_-]|[.,]\p{N})/u;

const UNREADABLE_ESCAPE = 'x';

function unescapeUrl(text: string): string {
  return text.replaceAll(/(?:%[\da-f]{2})+/giu, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return UNREADABLE_ESCAPE;
    }
  });
}

function joined(before: string, after: string, kind: FieldKind): boolean {
  if (kind === 'text') return JOINED_BEFORE.test(before) || JOINED_AFTER.test(after);
  const left = unescapeUrl(before);
  return left.endsWith('%') || JOINED_BEFORE.test(left) || JOINED_AFTER.test(unescapeUrl(after));
}

const LOCATION_ORIGIN = /^(?:[a-z][a-z\d+.-]*:\/\/[^/?#]*|[^/].*? \/ |[^/].*$)/isu;

function originLength(location: string): number {
  return LOCATION_ORIGIN.exec(location)?.[0].length ?? 0;
}

function* standaloneMatches(text: string, value: string, kind: FieldKind): Generator<number> {
  for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + value.length)) {
    if (!joined(text.slice(0, at), text.slice(at + value.length), kind)) yield at;
  }
}

function mentions(text: string | undefined, template: ParamTemplate, kind: FieldKind): boolean {
  return text !== undefined && spellings(template, kind).some((spelling) => !standaloneMatches(text, spelling.text, kind).next().done);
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
  const others = literalLeaves(params, templates);
  return templates.some((template) =>
    [...others, ...templates].some((other) => other !== template &&
      (mentions(other.value, template, 'text') || spellings(other, 'path').some(({ text }) => mentions(text, template, 'path')))));
}

export function templateText(text: string, templates: readonly ParamTemplate[], kind: FieldKind = 'text'): string {
  let out = '';
  let from = 0;
  const matches = templates
    .flatMap((template) => spellings(template, kind))
    .flatMap((spelling) => [...standaloneMatches(text, spelling.text, kind)].map((at) => ({ at, spelling })))
    .toSorted((a, b) => a.at - b.at || b.spelling.text.length - a.spelling.text.length);
  for (const { at, spelling } of matches) {
    if (at < from) continue;
    out += text.slice(from, at) + spelling.placeholder;
    from = at + spelling.text.length;
  }
  return out + text.slice(from);
}

function fill(value: string, encoding: string | undefined, kind: FieldKind): string | undefined {
  if (encoding === undefined) return value;
  return kind === 'path' && (encoding === 'uri' || encoding === 'form') ? encode(encoding, value) : undefined;
}

export function expandText(text: string, values: ReadonlyMap<string, string>, kind: FieldKind = 'text'): string | undefined {
  let missing = false;
  const expanded = text.replace(PLACEHOLDER, (_match, inner: string) => {
    const [pointer = '', encoding] = inner.split('|');
    const value = values.get(pointer.replaceAll('~2', '|').replaceAll('~3', '}'));
    const filled = value === undefined ? undefined : fill(value, encoding, kind);
    missing ||= filled === undefined;
    return filled ?? '';
  });
  return missing ? undefined : expanded;
}

interface StepInputs {
  readonly templates: readonly ParamTemplate[];
  readonly instruction: string;
  readonly params: Readonly<Record<string, JsonValue>> | undefined;
}

type BindingResult = { trace: ActionTrace; detail?: never } | { trace?: never; detail: string };

function bindingFailure(trace: ActionTrace, { templates, params }: StepInputs): string | undefined {
  const missing = 'Fill each unique() input by reference with type_param.';
  if (templates.length === 0) {
    return trace.actions.some((action) => action.name === 'type' && typeof action.value !== 'string') ? missing : undefined;
  }
  if (templatesCollide(params, templates)) return 'A unique() input overlaps another parameter. Use distinct values.';

  const inputs = new Set(templates.map(({ pointer }) => pointer));
  const used = new Set<string>();
  const literals = new Set(literalLeaves(params, templates).map(({ value }) => value));
  const holdsInput = (text: string) => templates.some(({ value }) => text.includes(value));
  for (const action of trace.actions) {
    if (action.name !== 'type' && action.name !== 'typeSecret' && action.name !== 'select' && action.name !== 'tap') return 'Split this step into simple forms. Only fills, fixed selections and a final button tap can replay with unique().';
    const { target } = action;
    if (target.position !== undefined) return 'The field needs a distinct label or test ID.';
    const { role: _role, ...identity } = target;
    if (Object.values(identity).some((field) => typeof field === 'string' && holdsInput(field))) return 'A unique() input appears in a target. Use a plain parameter for targets.';
    if (action.name === 'type') {
      if (typeof action.value === 'string') {
        if (!literals.has(action.value)) return 'A literal fill needs a plain parameter. Use type_param for unique() inputs.';
      } else {
        if (!inputs.has(action.value.param)) return missing;
        used.add(action.value.param);
      }
    }
    if (action.name === 'select' && !literals.has(action.value)) return 'A selected option needs a plain parameter.';
    if (action.name === 'tap' && (action !== trace.actions.at(-1) || target.role !== 'button')) return 'Use one final submit button.';
  }
  return inputs.size === used.size ? undefined : missing;
}

function mapResult(trace: ActionTrace, map: (text: string, field: FieldKind | 'start') => string | undefined): ActionTrace | undefined {
  const mapPath = (path: string) => {
    const at = originLength(path);
    const rest = map(path.slice(at), path === trace.startPath ? 'start' : 'path');
    const mapped = rest === undefined ? undefined : `${path.slice(0, at)}${rest}`;
    return mapped === undefined || mapped.length > MAX_TRACE_INPUT_CHARS ? undefined : mapped;
  };
  const startPath = trace.startPath === undefined ? undefined : mapPath(trace.startPath);
  if (trace.startPath !== undefined && startPath === undefined) return undefined;
  const endPath = trace.endPath === undefined ? undefined : mapPath(trace.endPath);
  if (trace.endPath !== undefined && endPath === undefined) return undefined;
  const actions = each(trace.actions, (action) => {
    if (action.onPath === undefined) return action;
    const onPath = mapPath(action.onPath);
    return onPath === undefined ? undefined : { ...action, onPath };
  });
  const verify = each(trace.verify, (check) => {
    const mapped = { ...check };
    for (const field of ['testId', 'name', 'text', 'withinTestId', 'expected'] as const) {
      const value = check[field];
      if (value === undefined) continue;
      const next = map(value, 'text');
      if (next === undefined) return undefined;
      mapped[field] = next;
    }
    return mapped;
  });
  if (!actions || !verify || !readChecks(verify)) return undefined;
  return { ...trace, actions, verify, ...(startPath === undefined ? {} : { startPath }), ...(endPath === undefined ? {} : { endPath }) };
}

export function templateTrace(trace: ActionTrace, inputs: StepInputs, start: ReadonlyMap<string, RedactedNode>): BindingResult {
  const detail = bindingFailure(trace, inputs);
  if (detail !== undefined) return { detail };
  if (JSON.stringify(trace).includes(PLACEHOLDER_PREFIX)) return { detail: 'The recording contains a reserved placeholder.' };
  const { templates, instruction } = inputs;
  if (templates.length === 0) return { trace };
  const shown = [instruction, ...[...start.values()].flatMap((node) => [node.name, node.text, node.value, node.testId, node.attributes?.['placeholder']])];
  const stale = templates.filter((template) => mentions(trace.startPath?.slice(originLength(trace.startPath)), template, 'path') || shown.some((text) => mentions(text, template, 'text')));
  const result = mapResult(trace, (text, field) => {
    if (field === 'start') return templateText(text, templates, 'path');
    return stale.some((template) => mentions(text, template, field)) ? undefined : templateText(text, templates, field);
  });
  return result === undefined ? { detail: 'The confirmation is ambiguous or exceeds the recording limits.' } : { trace: result };
}

export function expandTrace(trace: ActionTrace, inputs: StepInputs): BindingResult {
  const detail = bindingFailure(trace, inputs);
  if (detail !== undefined) return { detail };
  const invalid = { detail: 'The recorded confirmation cannot be bound to the current inputs.' };
  if (inputs.templates.length === 0) return JSON.stringify(trace).includes(PLACEHOLDER_PREFIX) ? invalid : { trace };
  const values = new Map(inputs.templates.map(({ pointer, value }) => [pointer, value]));
  const result = mapResult(trace, (text, field) => expandText(text, values, field === 'text' ? 'text' : 'path'));
  return result === undefined || JSON.stringify(result).includes(PLACEHOLDER_PREFIX) ? invalid : { trace: result };
}
