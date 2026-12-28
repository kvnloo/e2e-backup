import { KEY_NAMES, parseKey, type SemanticNode } from '@e2e-dev/core/engine';
import type { DriverCall, OpenMobileDriver } from './driver.ts';
import { keyboardOnScreen } from './nodes.ts';
import { unsupported } from './support.ts';
import type { Envelope, RawSnapshot } from './wire.ts';

export function keyboardShownIn({ keyboard, nodes, viewport }: Pick<RawSnapshot, 'keyboard' | 'nodes' | 'viewport'>): boolean | undefined {
  if (keyboard.state !== 'unknown') return keyboard.state === 'visible';
  return keyboardOnScreen(nodes, viewport) ? true : undefined;
}

export type SoftKey = { readonly kind: 'enter' } | { readonly kind: 'delete' } | { readonly kind: 'text'; readonly text: string };

export function softKey(key: string): SoftKey {
  const parsed = parseKey(key);
  if (parsed === undefined) {
    throw unsupported(`"${key}" is not a key: press takes one key in the form [Modifier+]...Key, a named key (${KEY_NAMES.join(', ')}) or one character`);
  }
  if (parsed.modifiers.length > 0) {
    throw unsupported(`a device surface cannot hold ${parsed.modifiers.join('+')}; press the key alone`);
  }
  if (parsed.key.kind === 'char') return { kind: 'text', text: parsed.key.char };
  switch (parsed.key.name) {
    case 'Enter':
      return { kind: 'enter' };
    case 'Space':
      return { kind: 'text', text: ' ' };
    case 'Backspace':
      return { kind: 'delete' };
    default:
      throw unsupported(
        `a device surface cannot press ${parsed.key.name}; only Enter, Space, Backspace, and single characters reach the soft keyboard`,
      );
  }
}

export function typesIntoNode(field: { readonly node: SemanticNode; readonly takesText: boolean }): boolean {
  return field.takesText && (field.node.role !== 'combobox' || field.node.states?.readonly === false);
}

export function deletesFromNode(node: SemanticNode): boolean {
  return node.role === 'textbox' || node.role === 'searchbox' || (node.role === 'combobox' && node.states?.readonly === false);
}

export function describeField(node: SemanticNode): string {
  const role = node.role ?? 'unknown';
  if (node.states?.disabled === true) return `a disabled ${role}`;
  if (node.states?.readonly === true) return `a read-only ${role}`;
  return role;
}

export function sendSoftKey(driver: OpenMobileDriver, key: SoftKey, call: DriverCall): Promise<Envelope<null>> {
  if (key.kind === 'text') return driver.typeText({ text: key.text, sensitive: false }, call);
  return driver.pressKey({ key: key.kind === 'enter' ? 'Enter' : 'Backspace' }, call);
}
