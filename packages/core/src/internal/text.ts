import { types } from 'node:util';
import type { TextPattern } from '../engine/contract.ts';
import type { TextMatch } from '../types.ts';
import { sanitizeText, TestError } from './errors.ts';
import { compilePattern } from './regexp.ts';

export type { TextPattern };

export function bound(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

export function boundIsAmbiguous(text: string, maxChars: number): boolean {
  return text.length > maxChars || (text.length >= maxChars - 1 && text.endsWith('…'));
}

export function normalizeText(text: string): string {
  if (!/\s\s|[^\S ]/u.test(text)) return text.trim();
  return text.replace(/\s+/gu, ' ').trim();
}

function hasNonAscii(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) > 0x7f) return true;
  }
  return false;
}

function normalizeForMatch(text: string): string {
  const collapsed = normalizeText(text);
  return hasNonAscii(collapsed) ? collapsed.normalize('NFC') : collapsed;
}

const REGEXP_SYNTAX_CHARS = new Set(['^', '$', '.', '*', '+', '?', '(', ')', '{', '}', '|', '/']);

function isQuantifierAt(source: string, index: number): boolean {
  const ch = source[index];
  if (ch === '?' || ch === '*' || ch === '+') return true;
  if (ch !== '{') return false;
  return /^\{[0-9]+(?:,[0-9]*)?\}/.test(source.slice(index));
}

function escapeSequenceLength(source: string, index: number, unicodeMode: boolean): number {
  const next = source[index + 1];
  if (next === undefined) return 1;
  if (next === 'x') {
    return /^[0-9a-fA-F]{2}/.test(source.slice(index + 2, index + 4)) ? 4 : 2;
  }
  if (next === 'u') {
    if (source[index + 2] === '{') {
      const close = source.indexOf('}', index + 3);
      return close === -1 ? 2 : close - index + 1;
    }
    return /^[0-9a-fA-F]{4}/.test(source.slice(index + 2, index + 6)) ? 6 : 2;
  }
  if (next === 'c') {
    return /^[A-Za-z]/.test(source[index + 2] ?? '') ? 3 : 2;
  }
  if (next === 'p' || next === 'P' || next === 'q') {
    if (source[index + 2] === '{') {
      const close = source.indexOf('}', index + 3);
      return close === -1 ? 2 : close - index + 1;
    }
    return 2;
  }
  if (next === 'k' && source[index + 2] === '<') {
    const close = source.indexOf('>', index + 3);
    return close === -1 ? 2 : close - index + 1;
  }
  if (unicodeMode && index + 2 < source.length) {
    const lead = source.charCodeAt(index + 1);
    const trail = source.charCodeAt(index + 2);
    if (lead >= 0xd800 && lead <= 0xdbff && trail >= 0xdc00 && trail <= 0xdfff) return 3;
  }
  return 2;
}

function groupHeaderLength(source: string, index: number): number {
  if (source[index] !== '(' || source[index + 1] !== '?') return 0;
  const third = source[index + 2];
  if (third === '<') {
    const fourth = source[index + 3];
    if (fourth === '=' || fourth === '!') return 4;
    const close = source.indexOf('>', index + 3);
    return close === -1 ? 2 : close - index + 1;
  }
  if (third === '=' || third === '!' || third === ':') return 3;
  let end = index + 2;
  while (end < source.length && /[a-zA-Z-]/.test(source[end]!)) end += 1;
  if (source[end] === ':') return end - index + 1;
  return 2;
}

function normalizeRegexpSource(source: string, flags: string): string {
  if (!hasNonAscii(source)) return source;
  const vMode = flags.includes('v');
  const unicodeMode = vMode || flags.includes('u');
  let out = '';
  let index = 0;
  let charClassDepth = 0;

  while (index < source.length) {
    const ch = source[index]!;
    if (charClassDepth > 0) {
      if (ch === '\\') {
        const len = index + 1 < source.length ? 2 : 1;
        out += source.slice(index, index + len);
        index += len;
        continue;
      }
      if (vMode && ch === '[') charClassDepth += 1;
      else if (ch === ']') charClassDepth -= 1;
      out += ch;
      index += 1;
      continue;
    }

    if (ch === '[') {
      charClassDepth = 1;
      out += ch;
      index += 1;
      continue;
    }
    if (ch === '\\') {
      const len = escapeSequenceLength(source, index, unicodeMode);
      out += source.slice(index, index + len);
      index += len;
      continue;
    }
    const headerLen = groupHeaderLength(source, index);
    if (headerLen > 0) {
      out += source.slice(index, index + headerLen);
      index += headerLen;
      continue;
    }
    if (REGEXP_SYNTAX_CHARS.has(ch)) {
      out += ch;
      index += 1;
      continue;
    }

    const start = index;
    while (index < source.length) {
      const next = source[index]!;
      if (next === '\\' || next === '[' || REGEXP_SYNTAX_CHARS.has(next)) break;
      index += 1;
    }
    const chunk = source.slice(start, index);
    if (!hasNonAscii(chunk)) {
      out += chunk;
      continue;
    }
    if (isQuantifierAt(source, index)) {
      let split = chunk.length - 1;
      if (unicodeMode && split > 0) {
        const lead = chunk.charCodeAt(split - 1);
        const trail = chunk.charCodeAt(split);
        if (lead >= 0xd800 && lead <= 0xdbff && trail >= 0xdc00 && trail <= 0xdfff) split -= 1;
      }
      const prefix = chunk.slice(0, split);
      out += (hasNonAscii(prefix) ? prefix.normalize('NFC') : prefix) + chunk.slice(split);
    } else {
      out += chunk.normalize('NFC');
    }
  }

  return out;
}

export function collapseText(text: string): string {
  return normalizeText(sanitizeText(text));
}

export function isTextMatch(value: unknown): value is TextMatch {
  return typeof value === 'string' || types.isRegExp(value);
}

/**
 * Converts a public TextMatch plus options into the wire TextPattern form.
 * Anything but a string or a RegExp (from any realm), such as a
 * Playwright-style predicate, is `INVALID_ARGUMENT`: read as a regexp it would
 * have no source and match everything.
 */
export function toTextPattern(match: TextMatch, options?: { exact?: boolean }): TextPattern {
  if (typeof match === 'string') {
    return { kind: 'string', value: match, exact: options?.exact ?? true };
  }
  if (!types.isRegExp(match)) {
    throw new TestError('INVALID_ARGUMENT', `pattern must be a string or RegExp, got ${typeof match}`);
  }
  return { kind: 'regexp', source: match.source, flags: normalizeRegexpFlags(match.flags) };
}

export function normalizeRegexpFlags(flags: string): string {
  const order = ['d', 'g', 'i', 'm', 's', 'u', 'v', 'y'];
  const present = new Set(flags.split(''));
  return order.filter((flag) => present.has(flag)).join('');
}

export interface TextComparison {
  readonly mode: 'equals' | 'contains';
  readonly normalize: boolean;
  readonly normalizeUnicode?: boolean | undefined;
  readonly ignoreCase?: boolean | undefined;
}

const DEFAULT_MATCH_COMPARISON: TextComparison = { mode: 'equals', normalize: true };

/**
 * Matches normalized text against a pattern. Both sides are whitespace- and
 * Unicode-NFC-normalized before matching. String matching is exact by default;
 * `exact: false` is case-insensitive substring matching. Regular expressions
 * use ECMAScript semantics with lastIndex reset before every match.
 */
export function matchesText(actual: string, pattern: TextPattern): boolean {
  return compareText(actual, pattern, DEFAULT_MATCH_COMPARISON);
}

function selectTextReader(normalize: boolean, normalizeUnicode: boolean): (text: string) => string {
  if (!normalize) return (text) => text;
  if (normalizeUnicode) return normalizeForMatch;
  return normalizeText;
}

export function compileTextMatcher(
  pattern: TextPattern,
  comparison: TextComparison = DEFAULT_MATCH_COMPARISON,
): (actual: string) => boolean {
  const normalizeUnicode = comparison.normalize && comparison.normalizeUnicode !== false;
  const read = selectTextReader(comparison.normalize, normalizeUnicode);
  if (pattern.kind === 'regexp') {
    const { source, flags } = pattern;
    const normalizedSource = normalizeUnicode ? normalizeRegexpSource(source, flags) : source;
    let rawTest: ((input: string) => boolean) | undefined;
    let normalizedTest: ((input: string) => boolean) | undefined;
    return (actual) => {
      rawTest ??= compilePattern(source, flags);
      if (!comparison.normalize) return rawTest(actual);
      const collapsed = normalizeText(actual);
      if (rawTest(collapsed)) return true;
      if (!normalizeUnicode) return false;
      const nfc = hasNonAscii(collapsed) ? collapsed.normalize('NFC') : collapsed;
      if (normalizedSource === source) return nfc !== collapsed && rawTest(nfc);
      normalizedTest ??= compilePattern(normalizedSource, flags);
      return normalizedTest(nfc);
    };
  }
  const foldLower = (text: string): string => {
    const folded = read(text).toLowerCase();
    // Lowercasing can yield a non-NFC sequence (e.g. Greek `ΜΑΪ́ΟΥ` -> `μαΐου`), so re-compose under NFC mode.
    return normalizeUnicode && hasNonAscii(folded) ? folded.normalize('NFC') : folded;
  };
  if (!pattern.exact) {
    const needle = foldLower(pattern.value);
    return (actual) => foldLower(actual).includes(needle);
  }
  const prepare = comparison.ignoreCase === true ? foldLower : read;
  const expected = prepare(pattern.value);
  return comparison.mode === 'equals'
    ? (actual) => prepare(actual) === expected
    : (actual) => prepare(actual).includes(expected);
}

export function compareText(actual: string, pattern: TextPattern, comparison: TextComparison): boolean {
  return compileTextMatcher(pattern, comparison)(actual);
}

export function withIgnoreCase(pattern: TextPattern, ignoreCase: boolean | undefined): TextPattern {
  if (pattern.kind !== 'regexp' || ignoreCase === undefined) return pattern;
  const flags = pattern.flags.replace('i', '');
  return { ...pattern, flags: normalizeRegexpFlags(ignoreCase ? `${flags}i` : flags) };
}

/** Renders a pattern for diagnostics. */
export function describePattern(pattern: TextPattern): string {
  if (pattern.kind === 'string') return JSON.stringify(pattern.value);
  return `/${pattern.source}/${pattern.flags}`;
}
