import { classifyError, E2EError } from '@e2e-dev/core/lib/internal/errors';
import type { FactoryRef } from '../session/default-engine.ts';
import type { SessionGateway } from '../session-tools/surface.ts';

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const BEFORE_CALL = /[A-Za-z0-9_$.]/;
const WORD_CHAR = /[A-Za-z0-9]/;
const REGEX_BEFORE_INVALID = /[A-Za-z0-9_$/.'")\]]/;
const REGEX_DELIMITER_BEFORE = /[(,:=[{]/;
const REGEX_FIRST_INVALID = /[/*\r\n]/;
const REGEX_FLAG = /[dgimsuvy]/;
const REGEX_AFTER_INVALID = /[A-Za-z0-9_$/]/;

interface Cursor {
  readonly text: string;
  index: number;
}

export function formatEngineOptionHints(
  text: string,
  ref: Pick<FactoryRef, 'package' | 'export'>,
  engineName?: string,
  gateway: SessionGateway = 'mcp',
): string {
  const names = factoryNames(ref, engineName);
  if (names.length === 0) return text;
  const pattern = new RegExp(`(?:${names.map(escapeRegExp).join('|')})\\(\\s*(?=\\{)`, 'y');
  let out = '';
  let last = 0;
  let index = 0;
  while (index < text.length) {
    const skippedEnd = quotedSpanEnd(text, index) ?? regexSpanEnd(text, index);
    if (skippedEnd !== undefined) {
      index = skippedEnd;
      continue;
    }
    if (index === 0 || !BEFORE_CALL.test(text[index - 1]!)) {
      pattern.lastIndex = index;
      const match = pattern.exec(text);
      if (match !== null) {
        const cursor: Cursor = { text, index: index + match[0].length };
        const optionsJson = parseObject(cursor, false);
        if (optionsJson !== undefined) {
          skipSpace(cursor);
          if (cursor.text[cursor.index] === ')') {
            cursor.index += 1;
            out += text.slice(last, index) + renderHint(ref, optionsJson, gateway);
            last = cursor.index;
            index = cursor.index;
            continue;
          }
        }
      }
    }
    index += 1;
  }
  return last === 0 ? text : out + text.slice(last);
}

function quotedSpanEnd(text: string, start: number): number | undefined {
  const quote = text[start];
  if (quote !== '"' && quote !== "'") return undefined;
  if (quote === "'" && start > 0 && WORD_CHAR.test(text[start - 1]!)) return undefined;
  let index = start + 1;
  while (index < text.length) {
    const ch = text[index]!;
    index += 1;
    if (ch === '\\') {
      if (index >= text.length) return undefined;
      index += 1;
      continue;
    }
    if (ch === quote) return index;
  }
  return undefined;
}

function regexSpanEnd(text: string, start: number): number | undefined {
  if (text[start] !== '/') return undefined;
  if (start > 0 && REGEX_BEFORE_INVALID.test(text[start - 1]!)) return undefined;
  const first = text[start + 1];
  if (first === undefined || REGEX_FIRST_INVALID.test(first)) return undefined;
  let before = start - 1;
  while (before >= 0 && (text[before] === ' ' || text[before] === '\t')) before -= 1;
  const afterDelimiter = before < 0 || REGEX_DELIMITER_BEFORE.test(text[before]!);
  if (!afterDelimiter && /\s/.test(first)) return undefined;
  let index = start + 1;
  let inClass = false;
  let lastWasSpace = false;
  while (index < text.length) {
    const ch = text[index]!;
    index += 1;
    if (ch === '\n' || ch === '\r') return undefined;
    if (ch === '\\') {
      if (index >= text.length) return undefined;
      const escaped = text[index]!;
      if (escaped === '\n' || escaped === '\r') return undefined;
      index += 1;
      lastWasSpace = false;
      continue;
    }
    if (ch === '[' && !inClass) {
      inClass = true;
      lastWasSpace = false;
      continue;
    }
    if (ch === ']' && inClass) {
      inClass = false;
      lastWasSpace = false;
      continue;
    }
    if (ch === '/' && !inClass) {
      if (!afterDelimiter && lastWasSpace) return undefined;
      const flags = new Set<string>();
      while (index < text.length && REGEX_FLAG.test(text[index]!)) {
        const flag = text[index]!;
        if (flags.has(flag)) return undefined;
        flags.add(flag);
        index += 1;
      }
      if (index < text.length && REGEX_AFTER_INVALID.test(text[index]!)) return undefined;
      return index;
    }
    lastWasSpace = /\s/.test(ch);
  }
  return undefined;
}

export function translateEngineOptionHints(
  cause: unknown,
  ref: Pick<FactoryRef, 'package' | 'export'>,
  engineName?: string,
  gateway: SessionGateway = 'mcp',
): unknown {
  const classified = classifyError(cause);
  const translated = formatEngineOptionHints(classified.message, ref, engineName, gateway);
  if (translated === classified.message) return cause;
  return new E2EError(classified.category, classified.code, translated, {
    retryable: classified.retryable,
    cause,
    ...(classified.details === undefined ? {} : { details: classified.details }),
  });
}

function factoryNames(ref: Pick<FactoryRef, 'package' | 'export'>, engineName: string | undefined): readonly string[] {
  const names = new Set<string>();
  if (engineName !== undefined && IDENTIFIER.test(engineName)) names.add(engineName);
  if (ref.export !== undefined && IDENTIFIER.test(ref.export)) names.add(ref.export);
  const segment = ref.package.split('/').at(-1);
  if (segment !== undefined && IDENTIFIER.test(segment)) names.add(segment);
  return [...names];
}

function renderHint(ref: Pick<FactoryRef, 'package' | 'export'>, optionsJson: string, gateway: SessionGateway): string {
  const parts = [
    `"package": ${JSON.stringify(ref.package)}`,
    ...(ref.export === undefined ? [] : [`"export": ${JSON.stringify(ref.export)}`]),
    `"options": ${optionsJson}`,
  ];
  const factory = `{${parts.join(', ')}}`;
  if (gateway === 'cli') {
    return `--engine '${factory.replaceAll("'", "'\\''")}'`;
  }
  return `{"engine": ${factory}}`;
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function skipSpace(cursor: Cursor): void {
  while (cursor.index < cursor.text.length && /\s/.test(cursor.text[cursor.index]!)) cursor.index += 1;
}

function parseObject(cursor: Cursor, allowEmpty: boolean): string | undefined {
  if (cursor.text[cursor.index] !== '{') return undefined;
  cursor.index += 1;
  skipSpace(cursor);
  if (cursor.text[cursor.index] === '}') {
    cursor.index += 1;
    return allowEmpty ? '{}' : undefined;
  }
  const entries: string[] = [];
  while (cursor.index < cursor.text.length) {
    skipSpace(cursor);
    if (cursor.text[cursor.index] === '}') {
      cursor.index += 1;
      return entries.length > 0 ? `{${entries.join(', ')}}` : undefined;
    }
    const key = parseKey(cursor);
    if (key === undefined) return undefined;
    skipSpace(cursor);
    let value = '"<value>"';
    if (cursor.text[cursor.index] === ':') {
      cursor.index += 1;
      const parsed = parseValue(cursor);
      if (parsed === undefined) return undefined;
      value = parsed;
    }
    entries.push(`${JSON.stringify(key)}: ${value}`);
    skipSpace(cursor);
    const next = cursor.text[cursor.index];
    if (next === ',') {
      cursor.index += 1;
      continue;
    }
    if (next === '}') {
      cursor.index += 1;
      return `{${entries.join(', ')}}`;
    }
    return undefined;
  }
  return undefined;
}

function parseKey(cursor: Cursor): string | undefined {
  const ch = cursor.text[cursor.index];
  if (ch === "'" || ch === '"') return parseRawString(cursor);
  const match = /^[A-Za-z_$][\w$]*/.exec(cursor.text.slice(cursor.index));
  if (match === null) return undefined;
  cursor.index += match[0].length;
  return match[0];
}

function parseValue(cursor: Cursor): string | undefined {
  skipSpace(cursor);
  const ch = cursor.text[cursor.index];
  if (ch === '{') return parseObject(cursor, true);
  if (ch === '[') return parseArray(cursor);
  if (ch === "'" || ch === '"') {
    const raw = parseRawString(cursor);
    return raw === undefined ? undefined : JSON.stringify(raw);
  }
  const rest = cursor.text.slice(cursor.index);
  const keyword = /^(?:true|false|null)(?![A-Za-z0-9_$])/.exec(rest);
  if (keyword !== null) {
    cursor.index += keyword[0].length;
    return keyword[0];
  }
  const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?(?![A-Za-z0-9_$])/.exec(rest);
  if (number !== null) {
    cursor.index += number[0].length;
    return number[0];
  }
  return undefined;
}

function parseArray(cursor: Cursor): string | undefined {
  if (cursor.text[cursor.index] !== '[') return undefined;
  cursor.index += 1;
  skipSpace(cursor);
  const items: string[] = [];
  if (cursor.text[cursor.index] === ']') {
    cursor.index += 1;
    return '[]';
  }
  while (cursor.index < cursor.text.length) {
    const item = parseValue(cursor);
    if (item === undefined) return undefined;
    items.push(item);
    skipSpace(cursor);
    const next = cursor.text[cursor.index];
    if (next === ',') {
      cursor.index += 1;
      skipSpace(cursor);
      if (cursor.text[cursor.index] === ']') {
        cursor.index += 1;
        return `[${items.join(', ')}]`;
      }
      continue;
    }
    if (next === ']') {
      cursor.index += 1;
      return `[${items.join(', ')}]`;
    }
    return undefined;
  }
  return undefined;
}

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  "'": "'",
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};

function parseRawString(cursor: Cursor): string | undefined {
  const quote = cursor.text[cursor.index];
  if (quote !== "'" && quote !== '"') return undefined;
  cursor.index += 1;
  let value = '';
  while (cursor.index < cursor.text.length) {
    const ch = cursor.text[cursor.index]!;
    cursor.index += 1;
    if (ch === quote) return value;
    if (ch === '\\') {
      if (cursor.index >= cursor.text.length) return undefined;
      const escaped = cursor.text[cursor.index]!;
      cursor.index += 1;
      const mapped = SIMPLE_ESCAPES[escaped];
      if (mapped !== undefined) {
        value += mapped;
        continue;
      }
      if (escaped === 'u') {
        const hex = cursor.text.slice(cursor.index, cursor.index + 4);
        if (!/^[0-9A-Fa-f]{4}$/.test(hex)) return undefined;
        cursor.index += 4;
        value += String.fromCharCode(Number.parseInt(hex, 16));
        continue;
      }
      return undefined;
    }
    value += ch;
  }
  return undefined;
}
