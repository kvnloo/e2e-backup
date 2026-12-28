import { collapseText } from '../internal/text.ts';
import type { RedactedNode } from './observation.ts';

const MAX_ROW_BUTTONS = 6;

export function withinParts(within: string): readonly string[] {
  if (!within.startsWith('[')) return [within];
  try {
    const parts: unknown = JSON.parse(within);
    return Array.isArray(parts) && parts.length > 0 && parts.every((part) => typeof part === 'string') ? parts : [within];
  } catch {
    return [within];
  }
}

export function firstLeafText(node: RedactedNode, skipButtons = false, except?: string): string | undefined {
  for (const child of node.children ?? []) {
    if (child.states?.hidden || child.ref.id === except || (skipButtons && child.role === 'button')) continue;
    const own = (child.children?.length ?? 0) === 0 ? (child.text ?? child.name ?? '').trim() : '';
    if (own !== '') return own;
    const deeper = firstLeafText(child, skipButtons, except);
    if (deeper !== undefined) return deeper;
  }
  return undefined;
}

function contains(node: RedactedNode, id: string): boolean {
  return node.ref.id === id || (node.children?.some((child) => contains(child, id)) ?? false);
}

export function sectionHeading(node: RedactedNode, except?: string): string | undefined {
  for (const child of node.children ?? []) {
    if (child.states?.hidden) continue;
    if (child.role === 'heading') {
      if (except !== undefined && contains(child, except)) continue;
      return ownLabel(child) ?? firstLeafText(child);
    }
    if (!child.role || child.role === 'generic' || child.role === 'other') {
      const heading = sectionHeading(child, except);
      if (heading) return heading;
    }
  }
  return undefined;
}

export function enclosingRow(id: string, nodes: ReadonlyMap<string, RedactedNode>, parents: ReadonlyMap<string, string>): RedactedNode | undefined {
  for (let key = parents.get(id); key !== undefined; key = parents.get(key)) {
    const parent = nodes.get(key);
    if (!parent || parent.role === 'dialog' || parent.role === 'alert' || parent.role === 'alertdialog') break;
    if (parent.role === 'row' || parent.role === 'listitem' || parent.role === 'article') return parent;
  }
  return undefined;
}

function rowButtons(row: RedactedNode, except: string): string[] {
  const buttons: string[] = [];
  const visit = (node: RedactedNode) => {
    if (node.states?.hidden || node.ref.id === except) return;
    if (node.role === 'button') {
      const label = ownLabel(node) ?? firstLeafText(node);
      if (label && /[\p{L}\p{N}]/u.test(label)) buttons.push(label);
    } else {
      node.children?.forEach(visit);
    }
  };
  visit(row);
  return buttons;
}

export function rowTitle(row: RedactedNode): string | undefined {
  const heading = row.role === 'article' ? sectionHeading(row) : undefined;
  return heading ?? firstLeafText(row, true);
}

export function rowLabel(row: RedactedNode, except: string, leaf: string | undefined, groups: readonly string[]): string | undefined {
  const name = groups.length || !leaf ? ownLabel(row) : undefined;
  const buttons = rowButtons(row, except);
  const titled = buttons.length > MAX_ROW_BUTTONS || (row.role === 'article' && sectionHeading(row, except) !== undefined);
  const labels = [...groups, ...(titled ? [] : buttons), leaf, name].filter(Boolean);
  const label = labels.length > 1 ? JSON.stringify(labels) : labels[0];
  return label && collapseText(label);
}

export function ownLabel(node: RedactedNode): string | undefined {
  const label = (node.name ?? node.text ?? '').trim();
  return label === '' ? undefined : label;
}
