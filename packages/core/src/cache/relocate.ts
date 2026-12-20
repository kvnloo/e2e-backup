/**
 * Deterministic target relocation.
 *
 * Re-finds a recorded target descriptor in a fresh observation: exactly one
 * node must match, or replay diverges. This is the conservative public
 * ReplayPolicy — no scoring, no vision, no fuzzy matching beyond reading a
 * minted test id by its shape (`descriptorTiers`). A tuned policy may
 * replace it behind the same seam; the fail-closed contract (one match or
 * hand off) is not tunable.
 *
 * Candidates are compared through the same `describeTarget` projection the
 * recorder used, so redaction, whitespace collapsing, and bounding cannot
 * make a node unequal to its own recording.
 */

import { enclosingRow, resultScopeLabel, sectionHeading } from '../agent/container-label.ts';
import type { RedactedNode } from '../agent/observation.ts';
import { containerKey, describeTarget, parentsOf, type Placement } from '../agent/actions.ts';
import type { TracePosition, TraceTargetDescriptor } from './trace.ts';

/**
 * Version of the replay/relocation policy, part of every cache key. Bumping
 * it cold-starts the cache — which is exactly right when the matching rules
 * change, because an entry recorded under different rules could relocate to a
 * different node.
 */
export const REPLAY_POLICY_VERSION = 'conservative/6';

/**
 * The share of the viewport a scrolled node must have covered when it was
 * addressed (`ScrollAction.spans`) to scroll as the viewport does once it
 * cannot be re-found: scrolling the main list and scrolling the screen are
 * the same gesture, while a smaller region that vanished is gone. A list
 * refused as the twin of one the recording saw (`twinLeft`) is not lost.
 */
export const MAIN_LIST_SHARE = 0.5;

export type RelocationFailure = 'target-not-found' | 'target-ambiguous';

export type RelocationResult =
  | { readonly kind: 'found'; readonly id: string }
  | { readonly kind: 'failed'; readonly failure: 'target-not-found' }
  /**
   * Several nodes share the matched identity; a caller with other evidence (a recorded point) may still tell them apart.
   * `twinLeft` marks named matches refused as twins of the recorded node: one match where the recording saw twins of it,
   * or one or more once the test id an earlier look found the node by is gone. Each is as likely a twin, so no other
   * evidence settles it and no candidate may be picked. A replay that looks again keeps the mark on later looks of that
   * relocation.
   */
  | { readonly kind: 'failed'; readonly failure: 'target-ambiguous'; readonly candidates: readonly string[]; readonly twinLeft?: true };

export type DescriptorField = keyof TraceTargetDescriptor;

/** A node's descriptor projection alongside its per-observation id. */
interface DescribedNode {
  readonly id: string;
  readonly descriptor: TraceTargetDescriptor;
}

/** Identity fields that must match whenever the recording captured them. */
const IDENTITY_FIELDS: readonly DescriptorField[] = ['role', 'name', 'testId', 'placeholder', 'inputPurpose'];

/** Text is identity too when neither a test id nor a name was recorded. */
const IDENTITY_FIELDS_WITH_TEXT: readonly DescriptorField[] = [...IDENTITY_FIELDS, 'text'];

/**
 * A descriptor with nothing to identify the control by: no test id, name,
 * text, or placeholder, only a role. An icon button and a form built
 * without labels are made of these. Such a descriptor relocates by its place
 * among the unnamed controls of its kind, and it is matched strictly
 * (`fieldsIdentical`): an unnamed textbox must never stand in for a named
 * one.
 */
function isAnonymous(descriptor: TraceTargetDescriptor): boolean {
  return (
    descriptor.testId === undefined &&
    descriptor.name === undefined &&
    descriptor.text === undefined &&
    descriptor.placeholder === undefined
  );
}

/**
 * Whether a descriptor can identify a node at all. Role or selector alone
 * cannot: a wrong match acts on the wrong control, so such a descriptor is
 * not relocatable. An anonymous one
 * is relocatable by its recorded place only when that place means something
 * on the next screen: it was the one unnamed control of its role, or it sits
 * in a named container (`within`) that tells it from its twins. A place
 * counted among twins with no container is an order, and rows that reorder
 * would hand the action to the wrong one, so such a target hands off.
 */
export function isRelocatableDescriptor(descriptor: TraceTargetDescriptor): boolean {
  return isWrappedButton(descriptor) || !isAnonymous(descriptor) || (descriptor.role !== undefined && isPlaced(descriptor));
}

/** Whether a recorded place tells the target apart: it was counted alone, or sits in a named container. */
function isPlaced(descriptor: TraceTargetDescriptor): boolean {
  const { position } = descriptor;
  return position !== undefined && (position.of === 1 || descriptor.within !== undefined);
}

/** The semantic tier of a descriptor: every identity field but the test id. */
function withoutTestId(descriptor: TraceTargetDescriptor): TraceTargetDescriptor {
  const { testId: _testId, ...semantic } = descriptor;
  return semantic;
}

/**
 * One rung of the matching ladder (`descriptorTiers`): the fields it
 * compares, and how it reads a candidate (`tierView`).
 */
export interface DescriptorTier {
  readonly kind: 'strict' | 'semantic' | 'shape';
  readonly descriptor: TraceTargetDescriptor;
}

/**
 * The tiers a recorded descriptor is matched in, strictest first:
 *
 * 1. **Strict** — every identity field the recording captured must match.
 * 2. **Semantic** — only when a `testId` was recorded and the remaining
 *    fields still identify the node: the same descriptor without it. Test
 *    ids are the strongest discriminator when stable, but some apps mint
 *    them per render; a node the semantic fields still identify has not
 *    moved, its label has not changed, and refusing it would fail on
 *    cosmetics.
 * 3. **Shape** — only when the test id is all that identifies the node and
 *    holds a minted part: the test id with each such part read as `#`
 *    (`rf__node-#`, `row-#-delete`), compared with candidates read the same
 *    way. A shape names no node alone, so a target matches by it only where
 *    a place means something (`relocateDescriptor`).
 *
 * Empty for a descriptor that identifies nothing.
 */
export function descriptorTiers(descriptor: TraceTargetDescriptor): readonly DescriptorTier[] {
  if (!isRelocatableDescriptor(descriptor)) return [];
  const strict: DescriptorTier = { kind: 'strict', descriptor };
  if (descriptor.testId === undefined || (isIdTarget(descriptor) && testIdShape(descriptor.testId) === undefined)) return [strict];
  const semantic = withoutTestId(descriptor);
  // A test id that churned is forgiven only when the semantic fields still
  // identify the node. Dropping it must not leave an anonymous descriptor: a
  // position counted among test-id twins says nothing about the unnamed
  // controls of that role, so it would relocate to an unrelated one.
  if (isRelocatableDescriptor(semantic) && !isAnonymous(semantic)) return [strict, { kind: 'semantic', descriptor: semantic }];
  const shape = testIdShape(descriptor.testId);
  return shape === undefined ? [strict] : [strict, { kind: 'shape', descriptor: { ...descriptor, testId: shape } }];
}

/** A candidate as a tier compares it: as described, or by its test id shape, undefined when it has none. */
export function tierView(tier: DescriptorTier, candidate: TraceTargetDescriptor): TraceTargetDescriptor | undefined {
  if (tier.kind !== 'shape') return candidate;
  return descriptorTiers(candidate).find((rung) => rung.kind === 'shape')?.descriptor;
}

/** Whether a tier tells nodes apart only by their count and place: an unnamed control, or a test id shape. */
function matchesByPlace(tier: DescriptorTier): boolean {
  return tier.kind === 'shape' || (isAnonymous(tier.descriptor) && !isWrappedButton(tier.descriptor));
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** A test id part an app mints: a hex id or hash, a cuid, a recent epoch time in seconds or milliseconds. */
const MINTED_TEST_ID_PART: readonly RegExp[] = [
  /^(?=.*\d)(?=.*[a-f])[0-9a-f]{8,}$/i,
  /^(?=(?:\D*\d){2})(?=.*[A-Za-z])[A-Za-z0-9]{8,}$/,
  /^1[5-9]\d{8}(?:\d{3})?$/,
];

/** The test id with each uuid and minted part read as `#`, undefined when it has none. */
function testIdShape(testId: string): string | undefined {
  const shape = testId
    .replace(UUID, '#')
    .split(/([-_:./]+)/)
    .map((part, index) => (index % 2 === 0 && MINTED_TEST_ID_PART.some((pattern) => pattern.test(part)) ? '#' : part))
    .join('');
  return shape === testId ? undefined : shape;
}

/** Every listed field the recording captured must be present and equal on the candidate. */
export function fieldsEqual(
  recorded: TraceTargetDescriptor,
  candidate: TraceTargetDescriptor,
  fields: readonly DescriptorField[],
): boolean {
  return fields.every((field) => recorded[field] === undefined || candidate[field] === recorded[field]);
}

/** Like `fieldsEqual`, but a field the recording lacks must be absent on the candidate too. */
function fieldsIdentical(
  recorded: TraceTargetDescriptor,
  candidate: TraceTargetDescriptor,
  fields: readonly DescriptorField[],
): boolean {
  return fields.every((field) => candidate[field] === recorded[field]);
}

/**
 * Descriptor projections per observation. A replay relocates every recorded
 * action, in two tiers, against the same node map (and again per settling
 * retry). The projection of
 * a node is a pure function of the node: it is computed once per observation
 * and shared by every lookup into it.
 */
const projections = new WeakMap<ReadonlyMap<string, RedactedNode>, readonly DescribedNode[]>();

/** Projects every node of an observation the way the recorder described its targets. */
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

/** A bounded or generated ID is not a durable key on its own. */
function stableId(node: RedactedNode): string | undefined {
  const id = node.testId;
  return id && id === describeTarget(node)?.testId && !id.includes('<secret:') && testIdShape(id) === undefined ? id : undefined;
}

/** Select once from the observed node. A later replay never falls back from an ambiguous locator. */
export function resultLocator(node: RedactedNode, check: unknown, nodes: ReadonlyMap<string, RedactedNode>, parents: ReadonlyMap<string, string>) {
  const scope = recordingIdScope(node, undefined, nodes, parents);
  if (scope === 'ambiguous') return undefined;
  const testId = stableId(node);
  let within = scope?.withinTestId;
  if (!within) {
    const row = enclosingRow(node.ref.id, nodes, parents);
    if (row) {
      within = stableId(row);
      if (!within) return undefined;
    }
  }
  const parent = within && [...nodes.values()].find((candidate) => candidate.testId === within);
  const withinLabel = parent && resultScopeLabel(parent, node.ref.id);
  const scoped = within ? { within, ...(withinLabel && { withinLabel }) } : {};
  const needsLabel = check === 'visible' && (node.name || node.text || node.value);
  if (testId && scope && !needsLabel) return { ...scoped, testId };
  if (node.role && node.name && check !== 'pattern') return { ...scoped, role: node.role, name: node.name };
  if (node.text && check !== 'pattern') return { ...scoped, text: node.text };
  return node.role ? { ...scoped, role: node.role } : undefined;
}

/** A nested dialog owns its own message. A button's label cannot prove what it confirms. */
function showsMessage(node: RedactedNode, message: string): boolean {
  if (node.states?.hidden || node.states?.secure || node.role === 'button') return false;
  if (node.text === message || (!node.children?.length && node.name === message)) return true;
  return node.children?.some((child) => !isDialog(child) && showsMessage(child, message)) ?? false;
}

/** Native alerts and regular dialogs both scope their confirmation buttons. */
function isDialog(node: RedactedNode): boolean {
  return node.role === 'alert' || node.role === 'alertdialog' || node.role === 'dialog';
}

/** Only the nearest visible dialog owns the control. */
export function enclosingAlert(id: string, nodes: ReadonlyMap<string, RedactedNode>, message?: string): RedactedNode | undefined {
  const parents = parentsOf(nodes);
  for (let key = parents.get(id); key !== undefined; key = parents.get(key)) {
    const node = nodes.get(key);
    if (!node || node.states?.hidden) return undefined;
    if (isDialog(node)) return message === undefined || showsMessage(node, message) ? node : undefined;
  }
  return undefined;
}

/** A neutral wrapper with a single button can carry its stable identity. */
function wrapperId(node: RedactedNode, nodes: ReadonlyMap<string, RedactedNode>, parents: ReadonlyMap<string, string>): string | undefined {
  if (node.role !== 'button' || node.testId) return undefined;
  const parent = nodes.get(parents.get(node.ref.id) ?? '');
  if (!parent || parent.children?.length !== 1) return undefined;
  if (parent.role || parent.name || parent.text) return undefined;
  const id = stableId(parent);
  if (!id || describeNodes(nodes).filter(({ descriptor }) => descriptor.testId === id).length !== 1) return undefined;
  for (let key = parents.get(parent.ref.id); key !== undefined; key = parents.get(key)) {
    const ancestor = nodes.get(key);
    if (!ancestor || ancestor.role === 'row' || ancestor.role === 'listitem' || ancestor.role === 'article') return undefined;
  }
  return id;
}

/** Choose the scope once, while the recorder still knows which control was used. */
export function recordingIdScope(
  node: RedactedNode,
  within: string | undefined,
  nodes: ReadonlyMap<string, RedactedNode>,
  parents: ReadonlyMap<string, string>,
): Placement['idScope'] {
  const testId = stableId(node);
  if (testId === undefined) {
    const withinTestId = wrapperId(node, nodes, parents);
    return withinTestId ? { withinTestId, ...(within && { within }) } : undefined;
  }
  const alone = (scope: TraceTargetDescriptor) =>
    tierMatches({ kind: 'strict', descriptor: { testId, ...scope } }, nodes, scope.within).length === 1;
  const unique = alone({});
  const record = enclosingRow(node.ref.id, nodes, parents);
  let needsScope = !unique;
  // A lone Delete button still belongs to its row. In contrast, the first
  // leaf of an unnamed layout group can just be a calculator display.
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
      // Virtualized rows can reuse the same ID for a different record.
      return (row || labelled) && within !== undefined ? { withinTestId, within } : { withinTestId };
    }
    if (row || labelled) {
      needsScope = true;
      break;
    }
  }
  if (!needsScope) return {};
  if (within !== undefined && alone({ within })) return { within };
  // A shared ID may label controls with distinct names. Never choose
  // between identical copies by their order in a changing list.
  const target = describeTarget(node)!;
  return tierMatches({ kind: 'strict', descriptor: target }, nodes, within).length === 1 ? undefined : 'ambiguous';
}

function isWrappedButton(target: TraceTargetDescriptor): boolean {
  return target.role === 'button' && !!target.withinTestId && isAnonymous(target);
}

/** A recorded ID stands alone. Neither a matching label nor a pixel can settle a duplicate. */
export function isIdTarget(target: TraceTargetDescriptor): boolean {
  return isWrappedButton(target) || (target.testId !== undefined && target.position === undefined && target.name === undefined && target.text === undefined);
}

/**
 * Relocates one descriptor against the nodes of a fresh observation, tier by
 * tier (`descriptorTiers`), each exactly-one-or-diverge. Ambiguity at any
 * tier diverges immediately: two candidates sharing the matched identity
 * cannot be told apart by waiting, and acting on either would be a guess.
 * The one exception is a recorded `position`: the recording itself found the
 * same twins and noted which one it acted on, so the same count of twins
 * resolves to the same one; any other count diverges as before.
 */
export function relocateDescriptor(
  descriptor: TraceTargetDescriptor,
  nodes: ReadonlyMap<string, RedactedNode>,
): RelocationResult {
  const { ids: matches, tier } = matchingIds(descriptor, nodes);
  if (tier === undefined) return { kind: 'failed', failure: 'target-not-found' };
  const { position } = descriptor;
  // A lone match is the node only where the recording saw no twin on the
  // tier that matched: one twin where it counted two is as likely the other
  // one. A tier that matches by place has only its count. The strict tier
  // has twins when the recording counted a position on it (one counted by
  // place belongs to the shape tier, `describePosition`), and the semantic
  // tier when the fields beside the test id matched other controls; a count
  // taken on the strict tier says nothing about the semantic one. A count
  // taken on a look an earlier action of the step changed proves nothing.
  // The strict tier of a nameless target with a test id ignores its text, so
  // its count may cover controls the text tells apart: a lone match showing
  // the recorded text is the node, unless the recording saw that text twice.
  const toldByText =
    matches.length === 1 &&
    descriptor.name === undefined &&
    descriptor.testId !== undefined &&
    descriptor.text !== undefined &&
    descriptor.twinsWithoutTestId !== true &&
    describeNodes(nodes).find((candidate) => candidate.id === matches[0])?.descriptor.text === descriptor.text;
  const countedNamed =
    tier.kind === 'strict' && position !== undefined && position.of > 1 && !toldByText && !descriptorTiers(descriptor).some(matchesByPlace);
  const twinned = descriptor.countedOnEarlierLook !== true && (countedNamed || (tier.kind === 'semantic' && descriptor.twinsWithoutTestId === true));
  const alone = matchesByPlace(tier) ? position?.of === 1 : !twinned;
  const positioned = position !== undefined && position.of === matches.length ? matches[position.index] : undefined;
  const id = matches.length === 1 && alone ? matches[0] : positioned;
  if (id !== undefined) {
    if (descriptor.alertText !== undefined && !enclosingAlert(id, nodes, descriptor.alertText)) {
      return { kind: 'failed', failure: 'target-not-found' };
    }
    if (descriptor.actionLabel !== undefined || descriptor.actionLabelPattern !== undefined) {
      const control = describeTarget(nodes.get(id)!);
      const label = control?.name ?? control?.text;
      // Only a counter explicitly marked in YAML may vary. A parenthesized year can name the record.
      const pattern = descriptor.actionLabelPattern;
      const matchesLabel = pattern === undefined ? label === descriptor.actionLabel
        : label !== pattern && label?.replace(/ \(\d+\)$/u, ' ({integer})') === pattern;
      if (!matchesLabel) return { kind: 'failed', failure: 'target-not-found' };
    }
    return { kind: 'found', id };
  }
  return { kind: 'failed', failure: 'target-ambiguous', candidates: matches, ...(matches.length === 1 && twinned ? { twinLeft: true } : {}) };
}

/**
 * The ids a descriptor matches in a fresh observation, in document order, and
 * the tier that matched: the strictest tier (`descriptorTiers`) that matches
 * anything decides, so a churned test id still falls back to the semantic
 * fields, and a minted one to its shape. No tier when nothing matches. The
 * recorder uses the same projection to notice, before it writes a target,
 * that the description alone would not tell the target from its twins.
 */
function matchingIds(
  descriptor: TraceTargetDescriptor,
  nodes: ReadonlyMap<string, RedactedNode>,
): { readonly ids: readonly string[]; readonly tier?: DescriptorTier } {
  for (const tier of descriptorTiers(descriptor)) {
    // A shape is tried only where a place means something, as for an unnamed
    // control: alone when recorded (`describePosition`), or in a named container.
    if (tier.kind === 'shape' && !isPlaced(descriptor)) continue;
    const matches = tierMatches(tier, nodes, descriptor.within);
    if (matches.length > 0) return { ids: matches, tier };
  }
  return { ids: [] };
}

/** Check the container only for candidates that already match the tier. */
function tierMatches(tier: DescriptorTier, nodes: ReadonlyMap<string, RedactedNode>, within: string | undefined): string[] {
  const candidates = describeNodes(nodes);
  let parents: ReadonlyMap<string, string> | undefined;
  const recorded = tier.descriptor;
  if (isWrappedButton(recorded)) {
    const wrappers = [...nodes.values()].filter((node) => node.testId === recorded.withinTestId);
    const child = wrappers.length === 1 ? wrappers[0]?.children?.[0] : undefined;
    parents = parentsOf(nodes);
    if (!child || wrapperId(child, nodes, parents) !== recorded.withinTestId) return [];
    if (within !== undefined && containerKey(child.ref.id, nodes, parents) !== within) return [];
    return [child.ref.id];
  }
  const equal = isAnonymous(recorded) ? fieldsIdentical : fieldsEqual;
  const byId = isIdTarget(recorded);
  const fields = recorded.testId === undefined && recorded.name === undefined ? IDENTITY_FIELDS_WITH_TEXT : IDENTITY_FIELDS;
  const scope = recorded.withinTestId;
  const containers = scope === undefined ? [] : candidates.filter((candidate) => candidate.descriptor.testId === scope);
  if (scope !== undefined && containers.length !== 1) return [];
  const parent = containers[0]?.id;
  const matches = candidates.filter((candidate) => {
    const view = tierView(tier, candidate.descriptor);
    if (view === undefined) return false;
    if (byId ? recorded.testId !== view.testId : !equal(recorded, view, fields)) return false;
    if (parent !== undefined) {
      parents ??= parentsOf(nodes);
      let id = parents.get(candidate.id);
      while (id !== undefined && id !== parent) id = parents.get(id);
      if (id === undefined) return false;
    }
    if (within === undefined) return true;
    parents ??= parentsOf(nodes);
    return containerKey(candidate.id, nodes, parents) === within;
  });
  // Check the role and input purpose only after uniqueness. A different
  // role on one of two copies cannot disambiguate a duplicated ID.
  if (byId && matches.length === 1 && !fieldsEqual(recorded, matches[0]!.descriptor, fields)) return [];
  return matches.map((candidate) => candidate.id);
}

/**
 * A counter of the group a descriptor matched on `nodes`: how many nodes of
 * a later observation the tier that matched here still matches, even when a
 * stronger or weaker tier matches there. The caller defines which nodes
 * count. Nothing when no tier matches.
 */
export function relocationGroupCounter(
  descriptor: TraceTargetDescriptor,
  nodes: ReadonlyMap<string, RedactedNode>,
): ((current: ReadonlyMap<string, RedactedNode>, eligible: (node: RedactedNode | undefined) => boolean) => number) | undefined {
  const { tier } = matchingIds(descriptor, nodes);
  if (tier === undefined) return undefined;
  return (current, eligible) => tierMatches(tier, current, descriptor.within).filter((id) => eligible(current.get(id))).length;
}

/**
 * How strict the tier a descriptor matches on `nodes` is: its place in
 * `descriptorTiers`, 0 for the strict tier. Tiers are not nested (the
 * semantic tier of a nameless target compares its text, the strict tier does
 * not), so whether a match is on a weaker tier than another look's is read
 * from this rank, never from whether that look's tier still matches.
 * Nothing when no tier matches.
 */
export function matchedTierRank(descriptor: TraceTargetDescriptor, nodes: ReadonlyMap<string, RedactedNode>): number | undefined {
  const { tier } = matchingIds(descriptor, nodes);
  return tier === undefined ? undefined : descriptorTiers(descriptor).findIndex((rung) => rung.kind === tier.kind);
}

/**
 * Whether a node its test id tells apart has twins once the test id is set
 * aside: other controls in its container that its semantic tier
 * (`descriptorTiers`) also matches on the screen it was acted on. Replay
 * falls back to that tier when the test id is gone, and a lone match there
 * is then as likely one of them. False for a node with no semantic tier.
 */
export function hasTwinsWithoutTestId(
  node: RedactedNode,
  within: string | undefined,
  nodes: ReadonlyMap<string, RedactedNode>,
): boolean {
  const described = describeTarget(node);
  if (described === undefined) return false;
  const semantic = descriptorTiers(described).find((tier) => tier.kind === 'semantic');
  return semantic !== undefined && tierMatches(semantic, nodes, within).length > 1;
}

/** Beyond this many twins a description is not a control set but a list; a position there would be noise. */
const MAX_POSITIONED_TWINS = 1000;

/**
 * Where `node` stands among the controls its own description matches on the
 * screen it was acted on, or undefined when the description already names it
 * alone. Recorded with the target so a replay can tell one "Set up" button per
 * card apart without an app change; a distinct label makes it unnecessary.
 */
export function describePosition(
  node: RedactedNode,
  within: string | undefined,
  nodes: ReadonlyMap<string, RedactedNode>,
): TracePosition | undefined {
  const described = describeTarget(node);
  if (described === undefined || (described.role === undefined && isAnonymous(described))) return undefined;
  // A target whose loosest tier matches by place, an unnamed control or a
  // test id shape, has no identity to match alone; its position is what
  // makes it relocatable, so it is counted among its twins on that tier even
  // when it is the only one, and described with a placeholder position to do so.
  const probe = { ...described, ...(within === undefined ? {} : { within }), position: { index: 0, of: 1 } };
  const tiers = descriptorTiers(probe);
  const loosest = tiers[tiers.length - 1];
  if (loosest === undefined) return undefined;
  const byPlace = matchesByPlace(loosest);
  const ids = byPlace ? tierMatches(loosest, nodes, within) : matchingIds(probe, nodes).ids;
  if (ids.length < (byPlace ? 1 : 2) || ids.length > MAX_POSITIONED_TWINS) return undefined;
  const index = ids.indexOf(node.ref.id);
  return index === -1 ? undefined : { index, of: ids.length };
}
