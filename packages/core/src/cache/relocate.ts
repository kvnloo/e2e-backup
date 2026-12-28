import { enclosingRow, sectionHeading } from '../agent/container-label.ts';
import type { RedactedNode } from '../agent/observation.ts';
import { containerKey, describeTarget, parentsOf, type Placement } from '../agent/actions.ts';
import type { TracePosition, TraceTargetDescriptor } from './trace.ts';

export const REPLAY_POLICY_VERSION = 'conservative/6';

export type RelocationFailure = 'target-not-found' | 'target-ambiguous';

export type RelocationResult =
  | { readonly kind: 'found'; readonly id: string }
  | { readonly kind: 'failed'; readonly failure: RelocationFailure };

interface DescribedNode {
  readonly id: string;
  readonly descriptor: TraceTargetDescriptor;
}

const IDENTITY_FIELDS = ['role', 'name', 'text', 'testId', 'placeholder', 'inputPurpose'] as const;

function isAnonymous(descriptor: TraceTargetDescriptor): boolean {
  return (
    descriptor.testId === undefined &&
    descriptor.name === undefined &&
    descriptor.text === undefined &&
    descriptor.placeholder === undefined
  );
}

export function isRelocatableDescriptor(descriptor: TraceTargetDescriptor): boolean {
  return !isAnonymous(descriptor) || (descriptor.role !== undefined && isPlaced(descriptor));
}

function isPlaced(descriptor: TraceTargetDescriptor): boolean {
  const { position } = descriptor;
  return position !== undefined && (position.of === 1 || descriptor.within !== undefined);
}

function fieldsEqual(recorded: TraceTargetDescriptor, candidate: TraceTargetDescriptor): boolean {
  return IDENTITY_FIELDS.every((field) => recorded[field] === undefined || candidate[field] === recorded[field]);
}

export function sameIdentity(left: TraceTargetDescriptor, right: TraceTargetDescriptor): boolean {
  return IDENTITY_FIELDS.every((field) => left[field] === right[field]);
}

const projections = new WeakMap<ReadonlyMap<string, RedactedNode>, readonly DescribedNode[]>();

function describeNodes(nodes: ReadonlyMap<string, RedactedNode>): readonly DescribedNode[] {
  const cached = projections.get(nodes);
  if (cached !== undefined) return cached;
  const described: DescribedNode[] = [];
  for (const [id, node] of nodes) {
    const descriptor = describeTarget(node);
    if (descriptor !== undefined) described.push({ id, descriptor });
  }
  projections.set(nodes, described);
  return described;
}

function stableId(node: RedactedNode): string | undefined {
  const id = node.testId;
  return id && id === describeTarget(node)?.testId && !id.includes('<secret:') ? id : undefined;
}

export function resultLocator(node: RedactedNode, check: unknown, nodes: ReadonlyMap<string, RedactedNode>, parents: ReadonlyMap<string, string>) {
  const located = locateResult(node, check, nodes, parents);
  return typeof located === 'string' ? undefined : located;
}

export function locateResult(node: RedactedNode, check: unknown, nodes: ReadonlyMap<string, RedactedNode>, parents: ReadonlyMap<string, string>) {
  const scope = recordingIdScope(node, undefined, nodes, parents);
  if (scope === 'ambiguous') return 'names a node that shares its test ID with another node on the screen, so a replay cannot tell them apart';
  const testId = stableId(node);
  let within = scope?.withinTestId;
  if (!within) {
    const row = enclosingRow(node.ref.id, nodes, parents);
    if (row) {
      within = stableId(row);
      if (!within) return 'names a node inside a row, list item or article that has no stable test ID, so a replay cannot tell it from the others';
    }
  }
  const scoped = within ? { withinTestId: within } : {};
  const needsLabel = check === 'visible' && (node.name || node.text || node.value);
  if (testId && scope && !needsLabel) return { ...scoped, testId };
  if (node.role && node.name) return { ...scoped, role: node.role, name: node.name };
  if (node.text) return { ...scoped, text: node.text };
  return node.role ? { ...scoped, role: node.role } : 'names a node with no stable test ID, role or fixed text to find it by';
}

function showsMessage(node: RedactedNode, message: string): boolean {
  if (node.states?.hidden || node.states?.secure || node.role === 'button') return false;
  if (node.text === message || (!node.children?.length && node.name === message)) return true;
  return node.children?.some((child) => !isDialog(child) && showsMessage(child, message)) ?? false;
}

function isDialog(node: RedactedNode): boolean {
  return node.role === 'alert' || node.role === 'alertdialog' || node.role === 'dialog';
}

export function enclosingAlert(id: string, nodes: ReadonlyMap<string, RedactedNode>, message?: string): RedactedNode | undefined {
  const parents = parentsOf(nodes);
  for (let key = parents.get(id); key !== undefined; key = parents.get(key)) {
    const node = nodes.get(key);
    if (!node || node.states?.hidden) return undefined;
    if (isDialog(node)) return message === undefined || showsMessage(node, message) ? node : undefined;
  }
  return undefined;
}

export function recordingIdScope(
  node: RedactedNode,
  within: string | undefined,
  nodes: ReadonlyMap<string, RedactedNode>,
  parents: ReadonlyMap<string, string>,
): Placement['idScope'] {
  const testId = stableId(node);
  if (testId === undefined) return undefined;
  const alone = (scope: TraceTargetDescriptor) => matchingIds({ testId, ...scope }, nodes).length === 1;
  const unique = alone({});
  const record = enclosingRow(node.ref.id, nodes, parents);
  let needsScope = !unique;
  for (let id = parents.get(node.ref.id); id !== undefined; id = parents.get(id)) {
    const parent = nodes.get(id);
    if (parent === undefined) break;
    if (record && parent !== record) continue;
    const row = parent === record;
    const section = parent.role === 'region' || parent.role === 'group';
    const labelled = isDialog(parent) || (parent.role === 'group' && (parent.name || parent.text))
      || (section && within !== undefined && (parent.name || parent.text || sectionHeading(parent)));
    if (unique && !row && !labelled) continue;
    const withinTestId = stableId(parent);
    if (withinTestId !== undefined && alone({ withinTestId })) {
      return (row || labelled) && within !== undefined ? { withinTestId, within } : { withinTestId };
    }
    if (row || labelled) {
      needsScope = true;
      break;
    }
  }
  if (!needsScope) return {};
  if (within !== undefined && alone({ within })) return { within };
  const target = { ...describeTarget(node), ...(within === undefined ? {} : { within }) };
  return matchingIds(target, nodes).length === 1 ? undefined : 'ambiguous';
}

function isIdTarget(target: TraceTargetDescriptor): boolean {
  return target.testId !== undefined && target.position === undefined && target.name === undefined && target.text === undefined;
}

export function relocateDescriptor(
  descriptor: TraceTargetDescriptor,
  nodes: ReadonlyMap<string, RedactedNode>,
): RelocationResult {
  const matches = isRelocatableDescriptor(descriptor) ? matchingIds(descriptor, nodes) : [];
  if (matches.length === 0) return { kind: 'failed', failure: 'target-not-found' };
  const { index, of } = descriptor.position ?? { index: 0, of: 1 };
  const id = of === matches.length ? matches[index] : undefined;
  if (id === undefined) return { kind: 'failed', failure: 'target-ambiguous' };
  if (descriptor.alertText !== undefined && !enclosingAlert(id, nodes, descriptor.alertText)) {
    return { kind: 'failed', failure: 'target-not-found' };
  }
  if (descriptor.actionLabel !== undefined) {
    const control = describeTarget(nodes.get(id)!);
    if ((control?.name ?? control?.text) !== descriptor.actionLabel) return { kind: 'failed', failure: 'target-not-found' };
  }
  return { kind: 'found', id };
}

function matchingIds(recorded: TraceTargetDescriptor, nodes: ReadonlyMap<string, RedactedNode>): string[] {
  const candidates = describeNodes(nodes);
  const { within, withinTestId } = recorded;
  const containers = withinTestId === undefined ? [] : candidates.filter((candidate) => candidate.descriptor.testId === withinTestId);
  if (withinTestId !== undefined && containers.length !== 1) return [];
  const container = containers[0]?.id;
  const equal = isAnonymous(recorded) ? sameIdentity : fieldsEqual;
  const byId = isIdTarget(recorded);
  let parents: ReadonlyMap<string, string> | undefined;
  const matches = candidates.filter(({ id, descriptor }) => {
    if (byId ? recorded.testId !== descriptor.testId : !equal(recorded, descriptor)) return false;
    if (container === undefined && within === undefined) return true;
    parents ??= parentsOf(nodes);
    if (container !== undefined) {
      let at = parents.get(id);
      while (at !== undefined && at !== container) at = parents.get(at);
      if (at === undefined) return false;
    }
    return within === undefined || containerKey(id, nodes, parents) === within;
  });
  if (byId && matches.length === 1 && !fieldsEqual(recorded, matches[0]!.descriptor)) return [];
  return matches.map(({ id }) => id);
}

const MAX_POSITIONED_TWINS = 1000;

export function describePosition(
  node: RedactedNode,
  within: string | undefined,
  nodes: ReadonlyMap<string, RedactedNode>,
  withinTestId?: string,
): TracePosition | undefined {
  const described = describeTarget(node);
  if (described === undefined || (described.role === undefined && isAnonymous(described))) return undefined;
  const ids = matchingIds(
    { ...described, ...(within === undefined ? {} : { within }), ...(withinTestId === undefined ? {} : { withinTestId }) },
    nodes,
  );
  if (ids.length < (isAnonymous(described) ? 1 : 2) || ids.length > MAX_POSITIONED_TWINS) return undefined;
  const index = ids.indexOf(node.ref.id);
  return index === -1 ? undefined : { index, of: ids.length };
}
