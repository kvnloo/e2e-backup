import type { JsonValue } from '@e2e-dev/core';
import { ConfigurationError, isSecret, TestError, validateJsonValue } from '@e2e-dev/core/engine';
import { message } from './support.ts';

export const KEEP_NAMES_HELPER = "const __name = ((define) => (target, value) => define(target, 'name', { value, configurable: true }))(({}).constructor.defineProperty);";

export function pageFunctionSource(fn: (...args: never[]) => unknown): string {
  const source = fn.toString().trim();
  // oxlint-disable-next-line typescript/no-implied-eval -- checks whether the function source parses without executing it
  const parse = (text: string) => new Function(`return (${text}\n);`);
  try {
    parse(source);
    return source;
  } catch {
    const ordinary = `function ${source}`;
    let expression: string;
    try {
      parse(ordinary);
      expression = ordinary;
    } catch (cause) {
      if (!/^async\b/.test(source)) {
        throw new TestError('EVALUATE_FAILED', 'page function cannot be serialized', { cause });
      }
      expression = `async function ${source.slice('async'.length)}`;
    }
    try {
      parse(expression);
      return expression;
    } catch (cause) {
      throw new TestError('EVALUATE_FAILED', 'page function cannot be serialized', { cause });
    }
  }
}

export function encodeArgument(arg: unknown): unknown {
  const copies = new Map<object, object>();
  const copy = (value: unknown): unknown => {
    if (typeof value !== 'object' || value === null) return value;
    const known = copies.get(value);
    if (known !== undefined) return known;
    if (isSecret(value)) throw new ConfigurationError('POLICY_DENIED', 'evaluate argument must not contain a Secret');
    const prototype: unknown = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) throw new TestError('INVALID_ARGUMENT', 'evaluate argument must be JSON-safe');
    const target: unknown[] | Record<string, unknown> = Array.isArray(value) ? [] : {};
    copies.set(value, target);
    if (Array.isArray(target)) {
      for (const item of Array.from(value as readonly unknown[])) target.push(copy(item));
    } else {
      for (const [key, item] of Object.entries(value)) Object.defineProperty(target, key, { value: copy(item), writable: true, enumerable: true, configurable: true });
    }
    return target;
  };
  const snapshot = copy(arg);
  validateJsonValue(snapshot, 'evaluate argument');
  const seen = new Map<object, number>();
  const encode = (value: unknown): unknown => {
    if (Object.is(value, -0)) return [3];
    if (typeof value !== 'object' || value === null) return value;
    const at = seen.get(value);
    if (at !== undefined) return [2, at];
    seen.set(value, seen.size);
    if (Array.isArray(value)) return [0, value.map(encode)];
    return [1, Object.entries(value).flatMap(([key, item]) => [key, encode(item)])];
  };
  return snapshot === undefined ? undefined : encode(snapshot);
}

function pageArgumentDecoder(): (wire: unknown) => unknown {
  const built: object[] = [];
  const decode = (wire: unknown): unknown => {
    if (typeof wire !== 'object' || wire === null) return wire;
    const node = wire as readonly [number, unknown];
    const kind = node[0];
    if (kind === 2) return built[node[1] as number];
    if (kind === 3) return -0;
    const parts = node[1] as readonly unknown[];
    if (kind === 0) {
      const list: unknown[] = [];
      built[built.length] = list;
      for (let i = 0; i < parts.length; i++) list[i] = decode(parts[i]);
      return list;
    }
    /* oxlint-disable oxc/no-accumulating-spread -- assignment cannot make an own key over an inherited read-only key or setter, a literal can without the page's mutable Object intrinsics, and it respreads only for inherited keys */
    let record: Record<string, unknown> = {};
    for (let i = 0; i < parts.length; i += 2) {
      const key = parts[i] as string;
      if (key in record) record = { ...record, [key]: undefined };
      else record[key] = undefined;
    }
    /* oxlint-enable oxc/no-accumulating-spread */
    built[built.length] = record;
    for (let i = 0; i < parts.length; i += 2) record[parts[i] as string] = decode(parts[i + 1]);
    return record;
  };
  return decode;
}

type EvaluationReport =
  | { ok: true; value?: JsonValue }
  | { ok: false; message: string }
  | { ok: false; invalid: string };

export function pageValueEncoder(): (root: unknown) => string | undefined {
  const { getOwnPropertyDescriptor, getPrototypeOf, hasOwn, keys, prototype: objectPrototype } = ({}).constructor as ObjectConstructor;
  const { isArray } = ([] as unknown[]).constructor as ArrayConstructor;
  const localFunctionPrototype = getPrototypeOf(() => {}) as object;
  const descriptorOfSource = getOwnPropertyDescriptor(localFunctionPrototype, 'toString');
  const source: unknown = descriptorOfSource && hasOwn(descriptorOfSource, 'value') && descriptorOfSource.value;
  const hasFrameMethod = (prototype: object, name: string): boolean => {
    const descriptor = getOwnPropertyDescriptor(prototype, name);
    if (!descriptor || !hasOwn(descriptor, 'value') || typeof descriptor.value !== 'function') return false;
    const functionPrototype: unknown = getPrototypeOf(descriptor.value);
    if (typeof functionPrototype !== 'function' || getPrototypeOf(functionPrototype) !== prototype) return false;
    if (typeof source !== 'function' || source.call(functionPrototype) !== source.call(localFunctionPrototype)) return false;
    const local = getOwnPropertyDescriptor(objectPrototype, name);
    return !!local && hasOwn(local, 'value') && typeof local.value === 'function' && source.call(descriptor.value) === source.call(local.value);
  };
  // oxlint-disable-next-line typescript/unbound-method -- captured before any page code runs and called with .call on each string
  const charCodeAt = ''.charCodeAt;
  const hex = '0123456789abcdef';
  const invalid = (reason: string): never => {
    // oxlint-disable-next-line typescript/only-throw-error -- the in-page encoder signals invalid values without relying on page globals
    throw { invalid: reason };
  };
  const quote = (text: string): string => {
    let out = '"';
    for (let i = 0; i < text.length; i++) {
      const code = charCodeAt.call(text, i);
      const escape = code === 34 || code === 92 || code < 32 || code === 0x2028 || code === 0x2029 || (code >= 0xd800 && code <= 0xdfff);
      out += escape ? `\\u${hex[code >> 12]}${hex[(code >> 8) & 15]}${hex[(code >> 4) & 15]}${hex[code & 15]}` : text[i];
    }
    return `${out}"`;
  };
  const ancestors: object[] = [];
  const encode = (value: unknown): string => {
    if (value === null) return 'null';
    switch (typeof value) {
      case 'string':
        return quote(value);
      case 'boolean':
        return value ? 'true' : 'false';
      case 'number':
        if (value !== value || value === Infinity || value === -Infinity) return invalid('contains a non-finite number');
        return value === 0 && 1 / value < 0 ? '-0' : `${value}`;
      case 'object':
        break;
      default:
        return invalid(`must be JSON-safe, found ${typeof value}`);
    }
    const array = isArray(value);
    const prototype: unknown = getPrototypeOf(value);
    if (!array && prototype !== null && prototype !== objectPrototype) {
      if (typeof prototype !== 'object' || getPrototypeOf(prototype) !== null) return invalid('must be JSON-safe');
      if (!hasFrameMethod(prototype, 'valueOf') && !hasFrameMethod(prototype, 'hasOwnProperty') && !hasFrameMethod(prototype, 'toString')) return invalid('must be JSON-safe');
    }
    for (let i = 0; i < ancestors.length; i++) {
      if (ancestors[i] === value) return invalid('contains a cycle');
    }
    ancestors[ancestors.length] = value;
    let text = '';
    if (array) {
      for (let i = 0; i < value.length; i++) text += `${i === 0 ? '' : ','}${encode(value[i])}`;
      text = `[${text}]`;
    } else {
      const record = value as Record<string, unknown>;
      const names = keys(record);
      for (let i = 0; i < names.length; i++) text += `${i === 0 ? '' : ','}${quote(names[i]!)}:${encode(record[names[i]!])}`;
      text = `{${text}}`;
    }
    ancestors.length -= 1;
    return text;
  };
  return (root) => (root === undefined ? undefined : encode(root));
}

export function compileEvaluation(source: string, hasArgument: boolean): (arg: unknown) => Promise<string> {
  try {
    // oxlint-disable-next-line typescript/no-implied-eval -- makes the boundary self-contained for execution inside the page
    return new Function(`
      ${KEEP_NAMES_HELPER}
      return (async (encode, decode, run) => {
        const report = (ok, key, text) => \`{"ok":\${ok}\${text === undefined ? '' : \`,"\${key}":\${text}\`}}\`;
        let value;
        try {
          ${hasArgument ? 'arguments[0] = decode(arguments[0]);' : ''}
          value = await run();
        } catch (cause) {
          let message;
          try {
            message = typeof cause?.message === 'string' ? cause.message : \`\${cause}\`;
          } catch {
            message = 'Page evaluation threw an unprintable value';
          }
          return report(false, 'message', encode(message));
        }
        try {
          return report(true, 'value', encode(value));
        } catch (cause) {
          if (cause !== null && typeof cause === 'object' && typeof cause.invalid === 'string') {
            return report(false, 'invalid', encode(cause.invalid));
          }
          return '{"ok":false,"message":"evaluate result cannot be read"}';
        }
      })((${pageValueEncoder.toString()})(), (${pageArgumentDecoder.toString()})(), async () => ((result) => typeof result === 'function' ? result(${hasArgument ? 'arguments[0]' : ''}) : result)((${source}\n)));
    `) as (arg: unknown) => Promise<string>;
  } catch (cause) {
    throw new TestError('EVALUATE_FAILED', message(cause), { cause });
  }
}

export function decodeEvaluation(text: string): JsonValue | undefined {
  let report: EvaluationReport;
  try {
    // oxlint-disable-next-line e2e/no-unchecked-json -- the text is what compileEvaluation's own boundary wrote
    report = JSON.parse(text) as EvaluationReport;
  } catch (cause) {
    throw new TestError('EVALUATE_FAILED', 'page evaluation returned an unreadable result', { cause });
  }
  if (report.ok) return report.value;
  if ('invalid' in report) throw new TestError('INVALID_ARGUMENT', `evaluate result ${report.invalid}`);
  throw new TestError('EVALUATE_FAILED', report.message);
}
