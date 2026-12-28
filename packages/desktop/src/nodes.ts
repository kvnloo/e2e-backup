import { OBSERVED_NAME_LIMIT, type SemanticNode, type ViewportSize } from '@e2e-dev/core/engine';

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface RawNode {
  readonly ref_id?: string;
  readonly role: string;
  readonly name?: string;
  readonly value?: string;
  readonly description?: string;
  readonly hint?: string;
  readonly level?: number;
  readonly placeholder?: string;
  readonly native_id?: { readonly kind: string; readonly value: string };
  readonly states?: readonly string[];
  readonly available_actions?: readonly string[];
  readonly scroll_axes?: readonly string[];
  readonly bounds?: Rect;
  readonly subtree_truncated?: boolean;
  readonly children_count?: number;
  readonly elided?: number;
  readonly children?: readonly RawNode[];
}

export interface RawSnapshot {
  readonly app?: string;
  readonly snapshot_id: string;
  readonly complete?: boolean;
  readonly timed_out?: boolean;
  readonly root_unread?: boolean;
  readonly truncated?: boolean;
  readonly tree: RawNode;
  readonly window?: { readonly id: string; readonly title?: string };
}

const MAX_LABEL_CHARS = 1_000;

export const ROOT_ID = 'root';

export interface NodeBinding {
  readonly id: string;
  readonly ref?: string;
  readonly role?: string;
  readonly name?: string;
  readonly states: SemanticNode['states'];
  readonly actions: readonly string[];
  readonly windowId?: string;
  readonly rect?: Rect;
  readonly stable: boolean;
  readonly likeness: string;
  readonly testId?: string;
  readonly interactive: boolean;
  readonly offscreenItems: boolean;
  readonly scrolledOut?: true;
}

export interface ProjectedScreen {
  readonly root: SemanticNode;
  readonly bindings: ReadonlyMap<string, NodeBinding>;
  readonly window: Rect;
  readonly viewport: ViewportSize;
  readonly secureRects: readonly Rect[] | undefined;
  readonly truncated: boolean;
  readonly elided: boolean;
  readonly cutShort: boolean;
  readonly windowRead?: ProjectedScreen;
  readonly timedOut: boolean;
  readonly rootUnread: boolean;
  readonly windowId?: string;
  readonly sheet?: string;
  readonly title?: string;
  readonly scrollTargets?: { readonly vertical?: string; readonly horizontal?: string };
  readonly focusedDisabled?: { readonly role?: string };
}

const ROLE_MAP: Readonly<Record<string, string>> = {
  alert: 'alert',
  alertdialog: 'alertdialog',
  application: 'application',
  article: 'article',
  banner: 'banner',
  button: 'button',
  cell: 'cell',
  checkbox: 'checkbox',
  column: 'columnheader',
  combobox: 'combobox',
  complementary: 'complementary',
  contentinfo: 'contentinfo',
  definition: 'definition',
  dialog: 'dialog',
  disclosure: 'button',
  document: 'document',
  form: 'form',
  grid: 'grid',
  group: 'group',
  heading: 'heading',
  image: 'image',
  incrementor: 'spinbutton',
  link: 'link',
  list: 'list',
  listbox: 'listbox',
  log: 'log',
  main: 'main',
  marquee: 'marquee',
  math: 'math',
  menu: 'menu',
  menubar: 'menubar',
  menubutton: 'button',
  menuitem: 'menuitem',
  navigation: 'navigation',
  note: 'note',
  option: 'option',
  outline: 'tree',
  paragraph: 'paragraph',
  popover: 'dialog',
  progressbar: 'progressbar',
  radiobutton: 'radio',
  radiogroup: 'radiogroup',
  region: 'region',
  row: 'row',
  scrollbar: 'scrollbar',
  search: 'search',
  separator: 'separator',
  sheet: 'dialog',
  slider: 'slider',
  statictext: 'text',
  status: 'status',
  switch: 'switch',
  tab: 'tab',
  tablist: 'tablist',
  tabpanel: 'tabpanel',
  table: 'table',
  term: 'term',
  textfield: 'textbox',
  timer: 'timer',
  toolbar: 'toolbar',
  tooltip: 'tooltip',
  treeitem: 'treeitem',
  webarea: 'document',
  window: 'window',
};

const CHECKABLE_ROLES = new Set(['checkbox', 'switch', 'radiobutton']);

const INPUT_ROLES = new Set(['textfield', 'combobox', 'slider', 'incrementor', 'datefield', 'timefield', 'colorwell']);

const TEXT_ROLES = new Set(['statictext', 'heading']);

const CONTENT_ROLES = new Set(['row', 'cell', 'treeitem', 'option', 'listitem']);

const DISPLAY_CONTAINER_ROLES = new Set(['group', 'row', 'cell', 'treeitem', 'option', 'listitem', 'layoutitem']);

const MAX_DISPLAY_LEAVES = 8;

const LAYOUT_PANE_ROLES = new Set(['scrollarea', 'splitgroup', 'tabpanel', 'region', 'main', 'navigation', 'complementary']);

const COLLECTION_ROLES = new Set(['outline', 'table', 'list', 'listbox', 'grid', 'browser', 'tablist', 'menubar', 'toolbar', 'menu']);

const NON_INTERACTIVE_LEAF_ROLES = new Set([
  'unknown',
  'scrollbar',
  'separator',
  'splitter',
  'progressbar',
  'levelindicator',
  'relevanceindicator',
  'matte',
  'layoutitem',
  'paragraph',
  'tooltip',
  'helptag',
]);

const ACTION_ROLES = new Set(['button', 'link', 'menuitem', 'menubutton']);

const PASSIVE_ACTIONS = new Set(['Scroll', 'ScrollTo']);

const MAX_LANDMARK_NODES = 64;
const MAX_LANDMARK_DEPTH = 4;

const MAX_CONTENT_SIG_NODES = 32;
const MAX_CONTENT_SIG_DEPTH = 4;

/** Raw roles of containers whose rows align cells under `columnheader` nodes. */
const TABLE_ROLES = new Set(['table', 'grid', 'outline', 'tree']);

/** Raw roles of rows whose direct cell children map to enclosing column headers. */
const ROW_ROLES = new Set(['row', 'treeitem']);

/** Raw roles of column header nodes inside a table, grid, or outline. */
const COLUMN_HEADER_ROLES = new Set(['column', 'columnheader']);

/** Raw roles that may sit between a table/outline and its rows without starting a new table. */
const TABLE_WRAPPER_ROLES = new Set(['group', 'rowgroup', 'scrollarea']);

/** Raw roles that are never data cells of a row (nested rows, headers, chrome, wrappers). */
const NON_CELL_ROLES = new Set([
  'row',
  'treeitem',
  'column',
  'columnheader',
  'disclosure',
  'image',
  'scrollbar',
  'splitter',
  'separator',
  'group',
  'table',
  'grid',
  'outline',
  'tree',
]);

/** Raw roles of containers whose non-interactive static text children may be reordered into visual reading order. */
const SUMMARY_GROUP_ROLES = new Set(['group', 'region', 'status']);

/** One column header extracted from a table, grid, or outline. */
interface ColumnHeader {
  readonly name: string | undefined;
  readonly bounds: Rect | undefined;
}

const STATE_NAMES = ['focused', 'disabled', 'secure', 'expanded', 'selected', 'hidden', 'pressed'] as const;

function label(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === '' ? undefined : value;
}

function shownText(node: RawNode): string | undefined {
  return label(node.value ?? node.name);
}

function collapsed(node: RawNode): boolean {
  return node.bounds !== undefined && (node.bounds.width <= 0 || node.bounds.height <= 0) && (node.children ?? []).length === 0 && (node.children_count ?? 0) === 0 && (node.elided ?? 0) === 0;
}

function concealed(node: RawNode): boolean {
  return node.states?.includes('offscreen') === true || node.states?.includes('hidden') === true || collapsed(node);
}

function contentText(node: RawNode, hidden: boolean): string | undefined {
  const texts: string[] = [];
  const collect = (parent: RawNode): void => {
    for (const child of parent.children ?? []) {
      if (!hidden && concealed(child)) continue;
      const shown = TEXT_ROLES.has(child.role) ? shownText(child) : undefined;
      if (shown === undefined) collect(child);
      else texts.push(shown.trim());
    }
  };
  collect(node);
  return label(texts.join(' '));
}

function transparent(raw: RawNode): boolean {
  if (raw.ref_id !== undefined || raw.native_id !== undefined || raw.states?.includes('secure') === true) return false;
  if (label(raw.name) !== undefined || label(raw.value) !== undefined) return false;
  return raw.role === 'group' || raw.role === 'unknown' || raw.role === 'layoutitem' || raw.role === 'matte' || raw.role === 'splitter';
}

function identityOf(node: RawNode, named = false): string {
  const name = node.name ?? (TEXT_ROLES.has(node.role) ? node.value : undefined) ?? '';
  const id = node.native_id?.value;
  if (id === undefined) return JSON.stringify(['name', node.role, name]);
  return JSON.stringify(named ? ['id+name', node.role, id, name] : ['id', node.role, id]);
}

function isUnnamed(node: RawNode): boolean {
  return node.native_id === undefined && label(node.name) === undefined;
}

function displayLabel(node: RawNode): string | undefined {
  if (!DISPLAY_CONTAINER_ROLES.has(node.role) || childrenCut(node)) return undefined;
  const parts: string[] = [];
  let leaves = 0;
  let totalChars = 0;
  let valid = true;
  const pushPart = (kind: 'text' | 'image', value: string): void => {
    const token = JSON.stringify([kind, value]);
    totalChars += token.length;
    if (totalChars > MAX_LABEL_CHARS) {
      valid = false;
      return;
    }
    parts.push(token);
  };
  const walk = (parent: RawNode): void => {
    for (const child of parent.children ?? []) {
      if (!valid) return;
      if (child.states?.includes('unread') === true || childrenCut(child)) {
        valid = false;
        return;
      }
      if (transparent(child)) {
        walk(child);
        continue;
      }
      if (TEXT_ROLES.has(child.role)) {
        const shown = shownText(child);
        if (shown !== undefined) {
          leaves += 1;
          if (leaves > MAX_DISPLAY_LEAVES) {
            valid = false;
            return;
          }
          pushPart('text', shown);
        }
        if ((child.children?.length ?? 0) > 0) walk(child);
        continue;
      }
      if (child.role === 'image' && (child.children?.length ?? 0) === 0) {
        leaves += 1;
        if (leaves > MAX_DISPLAY_LEAVES) {
          valid = false;
          return;
        }
        const imageName = label(child.name);
        if (imageName !== undefined) pushPart('image', imageName);
        continue;
      }
      valid = false;
      return;
    }
  };
  walk(node);
  if (!valid || parts.length === 0) return undefined;
  return JSON.stringify(parts);
}

function isNonInteractiveLeaf(node: RawNode, interactive: boolean): boolean {
  if (!NON_INTERACTIVE_LEAF_ROLES.has(node.role)) return false;
  if (interactive && DISPLAY_CONTAINER_ROLES.has(node.role)) return false;
  if ((node.children?.length ?? 0) > 0 || childrenCut(node)) return false;
  const actions = node.available_actions;
  return actions === undefined || actions.every((action) => PASSIVE_ACTIONS.has(action));
}

function landmarkSignature(node: RawNode): {
  readonly key: string;
  readonly headings: readonly string[];
  readonly hasContent: boolean;
  readonly hasInput: boolean;
  readonly hasAction: boolean;
  readonly capped: boolean;
} | undefined {
  if ((node.children?.length ?? 0) === 0 || childrenCut(node)) return undefined;
  const tokens: string[] = [];
  const seenTokens = new Set<string>();
  const headings: string[] = [];
  const seenHeadings = new Set<string>();
  let visited = 0;
  let valid = true;
  let hasContent = false;
  let hasInput = false;
  let hasAction = false;
  let capped = false;
  const addToken = (token: string): void => {
    if (seenTokens.has(token)) return;
    seenTokens.add(token);
    tokens.push(token);
  };
  const walk = (parent: RawNode, depth: number): void => {
    if (!valid) return;
    if (depth > MAX_LANDMARK_DEPTH) {
      capped = true;
      return;
    }
    for (const child of parent.children ?? []) {
      if (!valid) return;
      if (visited >= MAX_LANDMARK_NODES) {
        capped = true;
        return;
      }
      visited += 1;
      if (child.states?.includes('unread') === true) {
        valid = false;
        return;
      }
      if (COLLECTION_ROLES.has(child.role)) {
        hasContent = true;
        addToken(JSON.stringify([child.role, child.native_id?.value ?? '', label(child.name) ?? '']));
        continue;
      }
      if (childrenCut(child)) {
        valid = false;
        return;
      }
      if (transparent(child)) {
        walk(child, depth);
        continue;
      }
      if (child.role === 'heading') {
        const headingText = shownText(child) ?? '';
        const token = JSON.stringify(['heading', headingText]);
        addToken(token);
        if (headingText !== '' && !seenHeadings.has(token)) {
          seenHeadings.add(token);
          headings.push(token);
        }
        if ((child.children?.length ?? 0) > 0) walk(child, depth + 1);
        continue;
      }
      if (child.role === 'statictext') {
        if (shownText(child) !== undefined) hasContent = true;
        if ((child.children?.length ?? 0) > 0) walk(child, depth + 1);
        continue;
      }
      if (child.role === 'image') {
        if (label(child.name) !== undefined) hasContent = true;
        continue;
      }
      if (isUnnamed(child) && DISPLAY_CONTAINER_ROLES.has(child.role) && displayLabel(child) !== undefined) {
        hasContent = true;
        addToken(JSON.stringify([child.role, '', '']));
        continue;
      }
      if (INPUT_ROLES.has(child.role) || child.role === 'search') {
        hasInput = true;
        addToken(JSON.stringify([child.role, child.native_id?.value ?? '', label(child.name) ?? '']));
        continue;
      }
      if (ACTION_ROLES.has(child.role)) hasAction = true;
      const childName = label(child.name);
      const childId = child.native_id?.value;
      if (childId !== undefined || childName !== undefined) {
        addToken(JSON.stringify([child.role, childId ?? '', childName ?? '']));
      } else if ((child.children?.length ?? 0) > 0) {
        addToken(JSON.stringify([child.role, '', '']));
      }
      if ((child.children?.length ?? 0) > 0) walk(child, depth + 1);
    }
  };
  walk(node, 0);
  if (!valid) return undefined;
  return { key: JSON.stringify(tokens), headings, hasContent, hasInput, hasAction, capped };
}

function contentSignature(node: RawNode): string | undefined {
  if ((node.children?.length ?? 0) === 0 || childrenCut(node)) return undefined;
  const parts: string[] = [];
  let visited = 0;
  let valid = true;
  let hasTextOrImage = false;
  let totalChars = 0;
  const pushPart = (part: string): void => {
    totalChars += part.length;
    if (totalChars > MAX_LABEL_CHARS) {
      valid = false;
      return;
    }
    parts.push(part);
  };
  const walk = (parent: RawNode, depth: number): void => {
    if (!valid || depth > MAX_CONTENT_SIG_DEPTH) {
      valid = false;
      return;
    }
    for (const child of parent.children ?? []) {
      if (!valid) return;
      visited += 1;
      if (visited > MAX_CONTENT_SIG_NODES || child.states?.includes('unread') === true || childrenCut(child)) {
        valid = false;
        return;
      }
      if (transparent(child)) {
        walk(child, depth);
        continue;
      }
      if (TEXT_ROLES.has(child.role)) {
        const shown = shownText(child);
        if (shown !== undefined) {
          hasTextOrImage = true;
          pushPart(JSON.stringify([child.role, shown]));
        }
        if ((child.children?.length ?? 0) > 0) walk(child, depth + 1);
        continue;
      }
      if (child.role === 'image') {
        const imageName = label(child.name);
        if (imageName !== undefined) {
          hasTextOrImage = true;
          pushPart(JSON.stringify(['image', imageName]));
        }
        if ((child.children?.length ?? 0) > 0) walk(child, depth + 1);
        continue;
      }
      pushPart(JSON.stringify([child.role, child.native_id?.value ?? '', label(child.name) ?? '']));
      if ((child.children?.length ?? 0) > 0) walk(child, depth + 1);
    }
  };
  walk(node, 0);
  if (!valid || !hasTextOrImage || parts.length === 0) return undefined;
  return JSON.stringify(parts);
}

export interface ProjectOptions {
  readonly minimized?: boolean;
  readonly interactive?: boolean;
  readonly offscreenItems?: boolean;
  /** Enrich observations with table `column` attributes and visual row-band summary order (never enabled for `locate()`). */
  readonly forObservation?: boolean;
  readonly origin?: Rect;
  readonly onLookAlike?: (identity: string, nthGroup?: string) => void;
  readonly onCompleteParent?: (prior: string, disambiguated: boolean) => void;
  readonly onPriorSeen?: (identity: string) => void;
  readonly priorIdOf?: (identity: string) => string | undefined;
}

type HiddenAbove = false | 'scrolled' | 'other';

function controlState(node: RawNode, id: string, minimized: boolean, hiddenAbove: HiddenAbove) {
  const rawStates = new Set(node.states ?? []);
  const secure = rawStates.has('secure');
  const states: Record<string, boolean> = {};
  for (const state of STATE_NAMES) if (rawStates.has(state)) states[state] = true;
  if (rawStates.has('offscreen') || minimized || hiddenAbove !== false) states.hidden = true;
  const drawsNothing = id !== ROOT_ID && collapsed(node);
  if (drawsNothing) states.hidden = true;
  const scrolledOut = (rawStates.has('offscreen') || hiddenAbove === 'scrolled') && !minimized && hiddenAbove !== 'other' && !drawsNothing;
  if (CHECKABLE_ROLES.has(node.role) && !rawStates.has('indeterminate')) states.checked = rawStates.has('checked') || node.value === '1';
  else if (rawStates.has('checked')) states.checked = true;
  if (rawStates.has('collapsed')) states.expanded = false;
  if (node.role === 'combobox' || node.role === 'disclosure' || node.role === 'menubutton' || node.role === 'treeitem') {
    if (node.available_actions?.includes('Expand') === true || node.available_actions?.includes('Collapse') === true) states.expanded = rawStates.has('expanded');
  }
  const settable = node.available_actions?.includes('SetValue') === true;
  if (node.role === 'textfield' && (settable || rawStates.has('readonly'))) states.readonly = !settable;
  else if (node.role === 'combobox' && settable) states.readonly = false;
  return { secure, states, scrolledOut };
}

function controlText(node: RawNode, name: string | undefined, hidden: boolean): string | undefined {
  if (TEXT_ROLES.has(node.role)) return shownText(node);
  if (INPUT_ROLES.has(node.role)) return undefined;
  if (CONTENT_ROLES.has(node.role)) return contentText(node, hidden) ?? name;
  return name;
}

function controlValue(node: RawNode, secure: boolean): string | undefined {
  if (secure || TEXT_ROLES.has(node.role) || CHECKABLE_ROLES.has(node.role)) return undefined;
  return node.role === 'textfield' ? (node.value ?? '') : node.value;
}

function nodeAttributes(node: RawNode, name: string | undefined, secure: boolean, assignedColumn?: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  if (name !== undefined && !secure && !TEXT_ROLES.has(node.role) && name.length <= MAX_LABEL_CHARS) attributes.label = name;
  if (node.native_id !== undefined) attributes.identifier = node.native_id.value;
  const placeholder = label(node.placeholder);
  if (placeholder !== undefined) attributes.placeholder = placeholder;
  if (assignedColumn !== undefined && assignedColumn !== name && assignedColumn.length <= OBSERVED_NAME_LIMIT) attributes.column = assignedColumn;
  const hint = label(node.hint);
  if (hint !== undefined) attributes.hint = hint;
  const description = label(node.description);
  if (description !== undefined) attributes.description = description;
  if (node.native_id !== undefined) attributes['native-id-kind'] = node.native_id.kind;
  return attributes;
}

function wrapperVisibility(child: RawNode, inherited: HiddenAbove): HiddenAbove {
  if (inherited === 'other' || child.states?.includes('hidden') === true) return 'other';
  if (inherited === 'scrolled' || child.states?.includes('offscreen') === true) return 'scrolled';
  return false;
}

type LandmarkInfo = NonNullable<ReturnType<typeof landmarkSignature>>;

interface SiblingSignatures {
  readonly namedUnread: ReadonlySet<string>;
  readonly contentLabels: ReadonlyMap<RawNode, string>;
  readonly contentCounts: ReadonlyMap<string, number>;
  readonly textKeys: ReadonlyMap<RawNode, string>;
  readonly textCounts: ReadonlyMap<string, number>;
  readonly landmarks: ReadonlyMap<RawNode, LandmarkInfo>;
  readonly landmarkCounts: ReadonlyMap<string, number>;
  readonly headingCounts: ReadonlyMap<string, number>;
  readonly contentSigs: ReadonlyMap<RawNode, string>;
  readonly contentSigCounts: ReadonlyMap<string, number>;
}

interface ChildKeyContext {
  readonly plainKey: string;
  readonly namedKey: string;
  readonly plainCount: number;
  readonly namedCount: number;
  readonly namedIndex: number;
  readonly contentKey: string | undefined;
  readonly textKey: string | undefined;
  readonly landmarkKey: string | undefined;
  readonly contentSigKey: string | undefined;
}

function isUnread(child: RawNode): boolean {
  return child.states?.includes('unread') === true;
}

function indexLookAlikeSiblings(kept: readonly RawNode[], named: ReadonlyMap<string, number>): SiblingSignatures {
  const namedUnread = new Set<string>();
  const contentLabels = new Map<RawNode, string>();
  const contentCounts = new Map<string, number>();
  const textKeys = new Map<RawNode, string>();
  const textCounts = new Map<string, number>();
  const landmarks = new Map<RawNode, LandmarkInfo>();
  const landmarkCounts = new Map<string, number>();
  const headingCounts = new Map<string, number>();
  const contentSigs = new Map<RawNode, string>();
  const contentSigCounts = new Map<string, number>();
  for (const child of kept) {
    const namedKey = identityOf(child, true);
    const namedCount = named.get(namedKey) ?? 0;
    if (isUnread(child)) {
      if (namedCount > 1) namedUnread.add(namedKey);
      continue;
    }
    if (namedCount <= 1) {
      if (isUnnamed(child) && DISPLAY_CONTAINER_ROLES.has(child.role)) {
        const display = displayLabel(child);
        if (display !== undefined) {
          contentLabels.set(child, display);
          const contentKey = JSON.stringify(['content', namedKey, display]);
          contentCounts.set(contentKey, (contentCounts.get(contentKey) ?? 0) + 1);
        }
      }
      continue;
    }
    if (TEXT_ROLES.has(child.role) && (child.children?.length ?? 0) === 0 && !childrenCut(child)) {
      const shown = shownText(child);
      if (shown !== undefined && shown.length <= MAX_LABEL_CHARS) {
        const textKey = JSON.stringify(['text', namedKey, shown]);
        textKeys.set(child, textKey);
        textCounts.set(textKey, (textCounts.get(textKey) ?? 0) + 1);
      }
      continue;
    }
    const display = displayLabel(child);
    if (display !== undefined) {
      contentLabels.set(child, display);
      const contentKey = JSON.stringify(['content', namedKey, display]);
      contentCounts.set(contentKey, (contentCounts.get(contentKey) ?? 0) + 1);
      continue;
    }
    const lm = landmarkSignature(child);
    if (lm !== undefined) {
      landmarks.set(child, lm);
      const landmarkKey = JSON.stringify(['landmarks', namedKey, lm.key]);
      landmarkCounts.set(landmarkKey, (landmarkCounts.get(landmarkKey) ?? 0) + 1);
      for (const heading of lm.headings) {
        const headingKey = `${namedKey}\0${heading}`;
        headingCounts.set(headingKey, (headingCounts.get(headingKey) ?? 0) + 1);
      }
    }
    const cs = contentSignature(child);
    if (cs !== undefined) {
      contentSigs.set(child, cs);
      const contentSigKey = JSON.stringify(['content-sig', namedKey, cs]);
      contentSigCounts.set(contentSigKey, (contentSigCounts.get(contentSigKey) ?? 0) + 1);
    }
  }
  return {
    namedUnread,
    contentLabels,
    contentCounts,
    textKeys,
    textCounts,
    landmarks,
    landmarkCounts,
    headingCounts,
    contentSigs,
    contentSigCounts,
  };
}

function canUseLandmarkKey(
  child: RawNode,
  namedKey: string,
  lm: LandmarkInfo | undefined,
  landmarkKey: string | undefined,
  sigs: SiblingSignatures,
  interactive: boolean,
): boolean {
  if (lm === undefined || landmarkKey === undefined) return false;
  if (!isUnnamed(child) || sigs.landmarkCounts.get(landmarkKey) !== 1) return false;
  if (LAYOUT_PANE_ROLES.has(child.role)) return true;
  if (interactive || child.role !== 'group' || lm.capped) return false;
  if (!lm.hasContent && lm.key !== '[]') return true;
  return lm.hasInput && !lm.hasAction && lm.headings.some((heading) => sigs.headingCounts.get(`${namedKey}\0${heading}`) === 1);
}

function resolveSiblingKey(
  child: RawNode,
  ctx: ChildKeyContext,
  sigs: SiblingSignatures,
  prior: string | undefined,
  priorIdOf: ((identity: string) => string | undefined) | undefined,
  interactive: boolean,
): { readonly seen: string | undefined; readonly intrinsic: boolean } {
  if (isUnread(child)) return { seen: undefined, intrinsic: false };
  if (ctx.plainCount === 1) {
    if (ctx.contentKey !== undefined && prior !== undefined && priorIdOf?.(`${prior}/${ctx.contentKey}`) !== undefined) {
      return { seen: ctx.contentKey, intrinsic: false };
    }
    return { seen: ctx.plainKey, intrinsic: true };
  }
  if (ctx.namedCount === 1) return { seen: ctx.namedKey, intrinsic: true };
  if (sigs.namedUnread.has(ctx.namedKey)) return { seen: undefined, intrinsic: false };
  if (ctx.contentKey !== undefined && sigs.contentCounts.get(ctx.contentKey) === 1) return { seen: ctx.contentKey, intrinsic: false };
  if (ctx.textKey !== undefined && sigs.textCounts.get(ctx.textKey) === 1) return { seen: ctx.textKey, intrinsic: false };
  if (canUseLandmarkKey(child, ctx.namedKey, sigs.landmarks.get(child), ctx.landmarkKey, sigs, interactive)) return { seen: ctx.landmarkKey, intrinsic: false };
  if (ctx.contentSigKey !== undefined && sigs.contentSigCounts.get(ctx.contentSigKey) === 1) return { seen: ctx.contentSigKey, intrinsic: false };
  if (isNonInteractiveLeaf(child, interactive)) return { seen: JSON.stringify(['nth', ctx.namedKey, ctx.namedCount, ctx.namedIndex]), intrinsic: false };
  return { seen: undefined, intrinsic: false };
}

function notifyLookAlikes(
  prior: string | undefined,
  ctx: ChildKeyContext,
  sigs: SiblingSignatures,
  onLookAlike: ((identity: string, nthGroup?: string) => void) | undefined,
): void {
  if (prior === undefined || onLookAlike === undefined) return;
  if (ctx.plainCount > 1) onLookAlike(`${prior}/${ctx.plainKey}`);
  if (ctx.namedCount <= 1) return;
  const namedIdentity = `${prior}/${ctx.namedKey}`;
  onLookAlike(namedIdentity, namedIdentity);
  const hasUnread = sigs.namedUnread.has(ctx.namedKey);
  if (ctx.contentKey !== undefined && (hasUnread || (sigs.contentCounts.get(ctx.contentKey) ?? 0) > 1)) onLookAlike(`${prior}/${ctx.contentKey}`);
  if (ctx.textKey !== undefined && (hasUnread || (sigs.textCounts.get(ctx.textKey) ?? 0) > 1)) onLookAlike(`${prior}/${ctx.textKey}`);
  if (ctx.landmarkKey !== undefined && (hasUnread || (sigs.landmarkCounts.get(ctx.landmarkKey) ?? 0) > 1)) onLookAlike(`${prior}/${ctx.landmarkKey}`);
  if (ctx.contentSigKey !== undefined && (hasUnread || (sigs.contentSigCounts.get(ctx.contentSigKey) ?? 0) > 1)) onLookAlike(`${prior}/${ctx.contentSigKey}`);
}

export function projectSnapshot(
  raw: RawSnapshot,
  idFor: (identity: string | undefined) => string,
  {
    minimized = false,
    interactive = false,
    offscreenItems = false,
    forObservation = false,
    origin,
    onLookAlike,
    onCompleteParent,
    onPriorSeen,
    priorIdOf,
  }: ProjectOptions = {},
): ProjectedScreen {
  const window = origin ?? raw.tree.bounds ?? { x: 0, y: 0, width: 0, height: 0 };
  const bindings = new Map<string, NodeBinding>();
  const secureRects: Rect[] = [];
  let unmaskable = false;
  const scrollTargets: { vertical?: string; horizontal?: string } = {};
  let focusedDisabled: { readonly role?: string } | undefined;

  const project = (
    node: RawNode,
    id: string,
    keyed: boolean,
    stable: boolean,
    likeness: string,
    hiddenAbove: HiddenAbove,
    prior: string | undefined,
    activeColumns: readonly ColumnHeader[] = [],
    assignedColumn?: string,
  ): SemanticNode => {
    const role = ROLE_MAP[node.role] ?? (node.role === 'unknown' ? undefined : node.role);
    const { secure, states, scrolledOut } = controlState(node, id, minimized, hiddenAbove);
    const name = label(node.name ?? (TEXT_ROLES.has(node.role) ? node.value : undefined));
    const text = controlText(node, name, states.hidden === true);
    const value = controlValue(node, secure);
    const rect = node.bounds === undefined ? undefined : { x: node.bounds.x - window.x, y: node.bounds.y - window.y, width: node.bounds.width, height: node.bounds.height };
    if (secure) {
      if (rect === undefined || rect.width <= 0 || rect.height <= 0) unmaskable = true;
      else secureRects.push(rect);
    }
    const attributes = nodeAttributes(node, name, secure, assignedColumn);
    if (node.ref_id !== undefined && node.available_actions?.includes('Scroll') === true && states.hidden !== true && states.disabled !== true) {
      const axes = node.scroll_axes ?? [];
      if (scrollTargets.vertical === undefined && axes.includes('vertical')) scrollTargets.vertical = id;
      if (scrollTargets.horizontal === undefined && axes.includes('horizontal')) scrollTargets.horizontal = id;
    }
    bindings.set(id, {
      id,
      ...(node.ref_id === undefined ? {} : { ref: node.ref_id }),
      ...(role === undefined ? {} : { role }),
      ...(name === undefined ? {} : { name }),
      states,
      actions: node.available_actions ?? [],
      ...(raw.window === undefined ? {} : { windowId: raw.window.id }),
      ...(rect === undefined ? {} : { rect }),
      stable,
      likeness,
      interactive,
      offscreenItems,
      ...(scrolledOut ? { scrolledOut } : {}),
      ...(node.native_id === undefined || node.native_id.value === '' ? {} : { testId: node.native_id.value }),
    });
    const kept: RawNode[] = [];
    const underHidden = new Map<RawNode, 'scrolled' | 'other'>();
    let wrapperCut = false;
    const collect = (child: RawNode, throughHidden: HiddenAbove, target: RawNode[]): number => {
      if (!transparent(child)) {
        target.push(child);
        if (throughHidden !== false) underHidden.set(child, throughHidden);
        return 0;
      }
      if (child.states?.includes('focused') === true && child.states?.includes('disabled') === true && focusedDisabled === undefined) {
        const droppedRole = ROLE_MAP[child.role] ?? (child.role === 'unknown' ? undefined : child.role);
        focusedDisabled = droppedRole === undefined ? {} : { role: droppedRole };
      }
      if (childrenCut(child)) wrapperCut = true;
      const hiddenWrapper = wrapperVisibility(child, throughHidden);
      const lifted: RawNode[] = [];
      let innerWrappers = 0;
      for (const grandchild of child.children ?? []) innerWrappers += collect(grandchild, hiddenWrapper, lifted);
      const ordered =
        forObservation && child.role === 'group' && innerWrappers < 2 ? orderStaticSummaryChildren(lifted) : lifted;
      target.push(...ordered);
      return lifted.length > 0 ? Math.max(1, innerWrappers) : 0;
    };
    let liftedWrappers = 0;
    for (const child of node.children ?? []) liftedWrappers += collect(child, false, kept);
    const orderedKept =
      forObservation && SUMMARY_GROUP_ROLES.has(node.role) && liftedWrappers < 2 ? orderStaticSummaryChildren(kept) : kept;
    const isConcealed = (entry: RawNode): boolean => concealed(entry) || underHidden.has(entry);
    const tableColumns = forObservation && TABLE_ROLES.has(node.role) ? extractColumnHeaders(node.children ?? [], isConcealed) : undefined;
    const rowCells = forObservation && ROW_ROLES.has(node.role) && activeColumns.length > 0 ? mapRowCells(orderedKept, activeColumns) : undefined;
    const inheritedColumns = TABLE_WRAPPER_ROLES.has(node.role) ? activeColumns : [];
    const propagatedColumns = forObservation ? (tableColumns ?? inheritedColumns) : [];
    const tally = (named: boolean): Map<string, number> => {
      const counts = new Map<string, number>();
      for (const child of orderedKept) counts.set(identityOf(child, named), (counts.get(identityOf(child, named)) ?? 0) + 1);
      return counts;
    };
    const plain = tally(false);
    const named = tally(true);
    const sigs = indexLookAlikeSiblings(orderedKept, named);
    const namedCursor = new Map<string, number>();
    const cut = childrenCut(node) || wrapperCut;
    if (prior !== undefined && !cut) onCompleteParent?.(prior, !stable);
    const previousId = (key: string | undefined): string | undefined => {
      if (prior === undefined || key === undefined) return undefined;
      return priorIdOf?.(`${prior}/${key}`);
    };
    const hiddenByParent = scrolledOut ? 'scrolled' : 'other';
    const children = orderedKept.map((child) => {
      const plainKey = identityOf(child);
      const namedKey = identityOf(child, true);
      const plainCount = plain.get(plainKey) ?? 0;
      const namedCount = named.get(namedKey) ?? 0;
      const namedIndex = namedCursor.get(namedKey) ?? 0;
      namedCursor.set(namedKey, namedIndex + 1);
      const display = sigs.contentLabels.get(child);
      const lm = sigs.landmarks.get(child);
      const cs = sigs.contentSigs.get(child);
      const ctx: ChildKeyContext = {
        plainKey,
        namedKey,
        plainCount,
        namedCount,
        namedIndex,
        contentKey: display === undefined ? undefined : JSON.stringify(['content', namedKey, display]),
        textKey: sigs.textKeys.get(child),
        landmarkKey: lm === undefined ? undefined : JSON.stringify(['landmarks', namedKey, lm.key]),
        contentSigKey: cs === undefined ? undefined : JSON.stringify(['content-sig', namedKey, cs]),
      };
      const { seen, intrinsic } = resolveSiblingKey(child, ctx, sigs, prior, priorIdOf, interactive);
      const identity = cut ? undefined : seen;
      notifyLookAlikes(prior, ctx, sigs, onLookAlike);
      const childKeyed = keyed && identity !== undefined;
      const childStable = stable && intrinsic && identity !== undefined;
      const childId = idFor(childKeyed ? `${id}/${identity}` : undefined);
      if (!childKeyed && prior !== undefined && !cut && seen !== undefined) onPriorSeen?.(`${prior}/${seen}`);
      const childPrior = childKeyed ? childId : previousId(seen);
      const hidden = states.hidden === true ? hiddenByParent : (underHidden.get(child) ?? false);
      const childColumns = ROW_ROLES.has(node.role) && ROW_ROLES.has(child.role) ? activeColumns : propagatedColumns;
      return project(
        child,
        childId,
        childKeyed,
        childStable,
        `${likeness}/${plainCount || 1}`,
        hidden,
        childPrior,
        childColumns,
        rowCells?.get(child),
      );
    });
    return {
      ref: { id, revision: '' },
      ...(role === undefined ? {} : { role }),
      ...(name === undefined ? {} : { name }),
      ...(text === undefined ? {} : { text }),
      ...(value === undefined ? {} : { value }),
      ...(node.native_id === undefined || node.native_id.value === '' ? {} : { testId: node.native_id.value }),
      ...(secure ? { inputPurpose: 'password' as const } : {}),
      ...(Object.keys(states).length === 0 ? {} : { states }),
      ...(node.role === 'heading' ? headingLevel(node) : {}),
      ...(Object.keys(attributes).length === 0 ? {} : { attributes }),
      ...(rect === undefined ? {} : { rect }),
      ...(node.elided === undefined || node.elided <= 0 ? {} : { childrenOutOfView: node.elided }),
      ...(children.length === 0 ? {} : { children }),
    };
  };

  const root = project(raw.tree, ROOT_ID, true, true, '', false, ROOT_ID);
  const title = label(raw.tree.name) ?? label(raw.window?.title);
  return {
    root,
    bindings,
    window,
    viewport: { width: window.width, height: window.height },
    secureRects: unmaskable ? undefined : secureRects,
    truncated: raw.complete === false || raw.truncated === true || hasTruncatedSubtree(raw.tree),
    elided: hasElided(raw.tree),
    cutShort: raw.complete === false || raw.truncated === true,
    timedOut: raw.timed_out === true,
    rootUnread: raw.root_unread === true,
    ...(raw.window === undefined ? {} : { windowId: raw.window.id }),
    ...(title === undefined ? {} : { title }),
    ...(scrollTargets.vertical === undefined && scrollTargets.horizontal === undefined ? {} : { scrollTargets }),
    ...(focusedDisabled === undefined ? {} : { focusedDisabled }),
  };
}

export function withStatusItems(screen: ProjectedScreen, items: ProjectedScreen): ProjectedScreen {
  const bindings = new Map(screen.bindings);
  for (const [id, binding] of items.bindings) if (id !== ROOT_ID) bindings.set(id, binding);
  const vertical = screen.scrollTargets?.vertical ?? items.scrollTargets?.vertical;
  const horizontal = screen.scrollTargets?.horizontal ?? items.scrollTargets?.horizontal;
  const focusedDisabled = screen.focusedDisabled ?? items.focusedDisabled;
  return {
    ...screen,
    ...(vertical === undefined && horizontal === undefined
      ? {}
      : { scrollTargets: { ...(vertical === undefined ? {} : { vertical }), ...(horizontal === undefined ? {} : { horizontal }) } }),
    ...(focusedDisabled === undefined ? {} : { focusedDisabled }),
    windowRead: screen,
    root: { ...screen.root, children: [...(screen.root.children ?? []), ...(items.root.children ?? [])] },
    bindings,
    truncated: screen.truncated || items.truncated,
    elided: screen.elided || items.elided,
    cutShort: screen.cutShort || items.cutShort,
    timedOut: screen.timedOut || items.timedOut,
  };
}

function headingLevel(node: RawNode): { level?: number } {
  if (node.level !== undefined) return { level: node.level };
  const match = /\blevel (\d)\b/i.exec(node.description ?? '');
  return match === null ? {} : { level: Number(match[1]) };
}

function childrenCut(node: RawNode): boolean {
  return cutOff(node) || (node.elided ?? 0) > 0;
}

function cutOff(node: RawNode): boolean {
  return node.subtree_truncated === true || (node.children_count !== undefined && node.children_count > (node.children?.length ?? 0));
}

function hasTruncatedSubtree(node: RawNode): boolean {
  return cutOff(node) || (node.children ?? []).some(hasTruncatedSubtree);
}

function hasElided(node: RawNode): boolean {
  return (node.elided ?? 0) > 0 || (node.children ?? []).some(hasElided);
}

/** Raw roles of containers whose children represent data rows/cells/controls rather than a column header label. */
const HEADER_EXCLUDED_ROLES = new Set([
  'row',
  'treeitem',
  'cell',
  'textfield',
  'combobox',
  'checkbox',
  'switch',
  'radiobutton',
  'table',
  'grid',
  'outline',
  'tree',
]);

/** Whether a node carries horizontal bounds that can be aligned against column headers. */
function hasHorizontalSpan(bounds: Rect | undefined): bounds is Rect {
  return bounds !== undefined && bounds.width > 0;
}

/** Collects visible child text without trimming so core's secret ledger can redact exact whitespace-padded secrets before display. */
function rawContentText(node: RawNode, isConcealed: (entry: RawNode) => boolean): string | undefined {
  const texts: string[] = [];
  const collect = (parent: RawNode): void => {
    for (const child of parent.children ?? []) {
      if (isConcealed(child)) continue;
      const shown = TEXT_ROLES.has(child.role) ? shownText(child) : undefined;
      if (shown === undefined) collect(child);
      else texts.push(shown);
    }
  };
  collect(node);
  return label(texts.join(' '));
}

/** Whether a container may wrap column headers without starting a nested table. */
function isHeaderContainer(node: RawNode): boolean {
  return node.role === 'group' || node.role === 'row' || transparent(node);
}

interface ExtractedColumnHeader extends ColumnHeader {
  /** Fallback text from a single ambiguous statictext child inside an unnamed column, used only if no sibling header button resolves it. */
  readonly fallbackText?: string | undefined;
}

/**
 * Extracts an explicit header control (`columnheader` or a single non-row
 * `button`) or a single fallback static-text leaf from inside a column header
 * node, ignoring data cells, rows, inputs, and controls inside the data-row
 * region (macOS `AXColumn` often exposes all data cells/buttons in the column
 * as `AXChildren`).
 */
function headerChildLabel(
  node: RawNode,
  isConcealed: (entry: RawNode) => boolean,
  dataRowTop: number | undefined,
): { readonly name?: string | undefined; readonly fallbackText?: string | undefined; readonly bounds: Rect | undefined } | undefined {
  let explicitHeader: { readonly name: string; readonly bounds: Rect | undefined } | undefined;
  let singleButton: { readonly name: string; readonly bounds: Rect | undefined } | undefined;
  let buttonCount = 0;
  let singleText: { readonly name: string; readonly bounds: Rect | undefined } | undefined;
  let textCount = 0;
  let hasDataChild = false;

  const inDataRegion = (entry: RawNode): boolean =>
    dataRowTop !== undefined && entry.bounds !== undefined && entry.bounds.height > 0 && centerY(entry.bounds) >= dataRowTop;

  const visit = (parent: RawNode): void => {
    for (const child of parent.children ?? []) {
      if (isConcealed(child)) continue;
      if (HEADER_EXCLUDED_ROLES.has(child.role) || inDataRegion(child)) {
        hasDataChild = true;
        continue;
      }
      if (COLUMN_HEADER_ROLES.has(child.role)) {
        const controlName = normalizeColumnName(label(child.name) ?? rawContentText(child, isConcealed));
        if (controlName !== undefined && explicitHeader === undefined) {
          explicitHeader = { name: controlName, bounds: hasHorizontalSpan(child.bounds) ? child.bounds : undefined };
        }
        continue;
      }
      if (child.role === 'button') {
        buttonCount += 1;
        const controlName = normalizeColumnName(label(child.name) ?? rawContentText(child, isConcealed));
        if (controlName !== undefined && buttonCount === 1) {
          singleButton = { name: controlName, bounds: hasHorizontalSpan(child.bounds) ? child.bounds : undefined };
        }
        continue;
      }
      if (TEXT_ROLES.has(child.role)) {
        const text = normalizeColumnName(shownText(child));
        if (text !== undefined) {
          textCount += 1;
          if (textCount === 1) {
            singleText = { name: text, bounds: hasHorizontalSpan(child.bounds) ? child.bounds : undefined };
          }
        }
        continue;
      }
      if (child.role === 'group' || transparent(child)) {
        visit(child);
      }
    }
  };

  visit(node);
  if (explicitHeader !== undefined) return explicitHeader;
  if (!hasDataChild && buttonCount === 1 && singleButton !== undefined) return singleButton;
  if (!hasDataChild && buttonCount === 0 && textCount === 1 && singleText !== undefined) {
    return { fallbackText: singleText.name, bounds: singleText.bounds };
  }
  return undefined;
}

/** Validates a column header label without trimming or collapsing whitespace so core's secret ledger can redact exact matches before display. */
function normalizeColumnName(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === '' || value.length > OBSERVED_NAME_LIMIT) return undefined;
  return value;
}

/** One extracted column header, keeping unnamed slots in order so positional fallback stays aligned. */
function toColumnHeader(node: RawNode, isConcealed: (entry: RawNode) => boolean, dataRowTop: number | undefined): ExtractedColumnHeader {
  if (isConcealed(node)) return { name: undefined, bounds: undefined };
  const ownName = normalizeColumnName(label(node.name));
  const childHeader = ownName === undefined ? headerChildLabel(node, isConcealed, dataRowTop) : undefined;
  const name = ownName ?? childHeader?.name;
  const bounds = hasHorizontalSpan(node.bounds) ? node.bounds : childHeader?.bounds;
  return { name, bounds, ...(childHeader?.fallbackText === undefined ? {} : { fallbackText: childHeader.fallbackText }) };
}

/** Whether a node or its direct header wrappers contain column header roles (so a header row is not treated as a data row). */
function containsColumnHeaders(node: RawNode): boolean {
  for (const child of node.children ?? []) {
    if (COLUMN_HEADER_ROLES.has(child.role)) return true;
    if (isHeaderContainer(child) && containsColumnHeaders(child)) return true;
  }
  return false;
}

/** Collects `column`/`columnheader` nodes under a table's visible header group, header row, or transparent wrapper without crossing into nested tables. */
function collectHeaderNodes(
  node: RawNode,
  out: ExtractedColumnHeader[],
  isConcealed: (entry: RawNode) => boolean,
  dataRowTop: number | undefined,
): void {
  for (const child of node.children ?? []) {
    if (COLUMN_HEADER_ROLES.has(child.role)) {
      out.push(toColumnHeader(child, isConcealed, dataRowTop));
    } else if (isHeaderContainer(child) && !isConcealed(child)) {
      collectHeaderNodes(child, out, isConcealed, dataRowTop);
    }
  }
}

interface DataRowBoundsSummary {
  readonly hasDataRows: boolean;
  readonly minRowTop: number | undefined;
  readonly minRowBottom: number | undefined;
  readonly rowCellSpans: readonly (readonly { readonly left: number; readonly right: number }[])[];
}

/** Vertical span and sample cell intervals of visible data rows inside a table/outline, walking supported wrappers and transparent cell wrappers. */
function dataRowBoundsSummary(children: readonly RawNode[], isConcealed: (entry: RawNode) => boolean): DataRowBoundsSummary {
  let hasDataRows = false;
  let minRowTop: number | undefined;
  let minRowBottom: number | undefined;
  const rowCellSpans: { readonly left: number; readonly right: number }[][] = [];
  const considerBox = (bounds: Rect | undefined): void => {
    if (bounds === undefined || bounds.height <= 0) return;
    const bottom = bounds.y + bounds.height;
    if (minRowTop === undefined || bounds.y < minRowTop) minRowTop = bounds.y;
    if (minRowBottom === undefined || bottom < minRowBottom) minRowBottom = bottom;
  };
  const collectCells = (
    nodes: readonly RawNode[],
    rowHasBounds: boolean,
    spans: { readonly left: number; readonly right: number }[],
  ): void => {
    for (const cell of nodes) {
      if (isConcealed(cell)) continue;
      if (transparent(cell)) {
        collectCells(cell.children ?? [], rowHasBounds, spans);
        continue;
      }
      if (NON_CELL_ROLES.has(cell.role)) continue;
      if (!rowHasBounds) considerBox(cell.bounds);
      if (hasHorizontalSpan(cell.bounds)) spans.push({ left: cell.bounds.x, right: cell.bounds.x + cell.bounds.width });
    }
  };
  const visit = (nodes: readonly RawNode[]): void => {
    for (const child of nodes) {
      if (isConcealed(child) || TABLE_ROLES.has(child.role)) continue;
      if (ROW_ROLES.has(child.role) && !containsColumnHeaders(child)) {
        hasDataRows = true;
        const rowHasBounds = child.bounds !== undefined && child.bounds.height > 0;
        if (rowHasBounds) considerBox(child.bounds);
        const spans: { readonly left: number; readonly right: number }[] = [];
        collectCells(child.children ?? [], rowHasBounds, spans);
        if (spans.length > 0 && rowCellSpans.length < 20) rowCellSpans.push(spans);
      } else if (TABLE_WRAPPER_ROLES.has(child.role) || transparent(child)) {
        visit(child.children ?? []);
      }
    }
  };
  visit(children);
  return { hasDataRows, minRowTop, minRowBottom, rowCellSpans };
}

interface HeaderButton {
  readonly name: string;
  readonly bounds: Rect;
  readonly fromHeaderGroup: boolean;
}

/** Collects visible header button labels (such as AppKit `NSTableHeaderView` sort buttons) above data rows, excluding inline-row and footer buttons. */
function collectHeaderButtons(
  children: readonly RawNode[],
  isConcealed: (entry: RawNode) => boolean,
  minRowBottom: number | undefined,
): readonly HeaderButton[] {
  const buttons: HeaderButton[] = [];
  const pushButton = (node: RawNode, fromHeaderGroup: boolean): void => {
    if (node.role !== 'button' || isConcealed(node) || !hasHorizontalSpan(node.bounds) || node.bounds.height <= 0) return;
    if (minRowBottom !== undefined && node.bounds.y >= minRowBottom) return;
    const name = normalizeColumnName(label(node.name) ?? rawContentText(node, isConcealed));
    if (name !== undefined) buttons.push({ name, bounds: node.bounds, fromHeaderGroup });
  };
  const visit = (nodes: readonly RawNode[]): void => {
    for (const child of nodes) {
      if (isConcealed(child)) continue;
      if (child.role === 'button') {
        pushButton(child, false);
      } else if (child.role === 'group') {
        const groupChildren = child.children ?? [];
        if (groupChildren.length > 0 && groupChildren.every((entry) => entry.role === 'button' || COLUMN_HEADER_ROLES.has(entry.role))) {
          const isAnonymousHeaderGroup = label(child.name) === undefined && label(child.value) === undefined;
          for (const entry of groupChildren) pushButton(entry, isAnonymousHeaderGroup);
        } else if (transparent(child)) {
          visit(groupChildren);
        }
      } else if (transparent(child)) {
        visit(child.children ?? []);
      }
    }
  };
  visit(children);
  return buttons;
}

/** How many distinct cells in a visible row have a distinct button in `strip` as their best horizontal overlap match. */
function alignedCellCount(strip: readonly HeaderButton[], rowCellSpans: readonly (readonly { readonly left: number; readonly right: number }[])[]): number {
  let bestCount = 0;
  for (const cells of rowCellSpans) {
    const matchedButtons = new Set<number>();
    const matchedCells = new Set<number>();
    for (let cellIndex = 0; cellIndex < cells.length; cellIndex += 1) {
      const cell = cells[cellIndex]!;
      let bestOverlap = 0;
      let bestBtn: number | undefined;
      for (let btnIndex = 0; btnIndex < strip.length; btnIndex += 1) {
        const button = strip[btnIndex]!;
        const overlap = Math.min(cell.right, button.bounds.x + button.bounds.width) - Math.max(cell.left, button.bounds.x);
        if (overlap > bestOverlap) {
          bestOverlap = overlap;
          bestBtn = btnIndex;
        }
      }
      if (bestBtn !== undefined) {
        matchedButtons.add(bestBtn);
        matchedCells.add(cellIndex);
      }
    }
    const count = Math.min(matchedButtons.size, matchedCells.size);
    if (count > bestCount) bestCount = count;
  }
  return bestCount;
}

/** Whether a lone header-button candidate spans at least half the width of an aligned visible cell. */
function spansAlignedCell(
  button: HeaderButton,
  rowCellSpans: readonly (readonly { readonly left: number; readonly right: number }[])[],
): boolean {
  const btnLeft = button.bounds.x;
  const btnRight = btnLeft + button.bounds.width;
  for (const cells of rowCellSpans) {
    for (const cell of cells) {
      const overlap = Math.min(cell.right, btnRight) - Math.max(cell.left, btnLeft);
      if (overlap >= (cell.right - cell.left) * 0.5) return true;
    }
  }
  return false;
}

/**
 * Picks the disjoint horizontal header strip of buttons immediately above the
 * data rows when `AXColumn` nodes are absent, unnamed without bounds, or
 * partially pruned in interactive snapshots. Evaluates all candidate strips
 * against row cell geometry so action toolbars above the header do not override
 * the real sort-button strip.
 */
function headersFromButtons(buttons: readonly HeaderButton[], summary: DataRowBoundsSummary): readonly HeaderButton[] {
  if (!summary.hasDataRows || buttons.length === 0) return [];
  const rows: HeaderButton[][] = [];
  for (const button of buttons.toSorted((a, b) => centerY(a.bounds) - centerY(b.bounds) || a.bounds.x - b.bounds.x)) {
    const existing = rows.find((row) => sameVisualRow(row[0]!.bounds, button.bounds));
    if (existing !== undefined) existing.push(button);
    else rows.push([button]);
  }
  let bestStrip: { readonly buttons: readonly HeaderButton[]; readonly aligned: number; readonly y: number } | undefined;
  for (const row of rows) {
    const sorted = row.toSorted((a, b) => a.bounds.x - b.bounds.x);
    let disjoint = true;
    for (let index = 1; index < sorted.length; index += 1) {
      const prev = sorted[index - 1]!.bounds;
      const curr = sorted[index]!.bounds;
      if (curr.x < prev.x + prev.width - 2) {
        disjoint = false;
        break;
      }
    }
    if (!disjoint) continue;
    const allGrouped = sorted.every((button) => button.fromHeaderGroup);
    const minCount = allGrouped ? 1 : 2;
    if (sorted.length < minCount) continue;
    const aligned = alignedCellCount(sorted, summary.rowCellSpans);
    if (summary.rowCellSpans.length > 0) {
      // Every candidate strip must align distinct buttons with distinct cells (at least 2 for multi-button strips),
      // so two narrow action buttons sitting above a single wide column are not mistaken for column headers.
      if (aligned < Math.min(2, sorted.length)) continue;
      // A lone grouped button must span at least half of an aligned cell's width so a narrow action button is not mistaken for a column header.
      if (sorted.length === 1 && !spansAlignedCell(sorted[0]!, summary.rowCellSpans)) continue;
    } else if (!allGrouped) {
      continue;
    }
    const y = sorted.reduce((sum, button) => sum + centerY(button.bounds), 0) / sorted.length;
    // Prefer the strip immediately above the data rows (largest y), breaking ties by wider cell alignment.
    if (bestStrip === undefined || y > bestStrip.y || (y === bestStrip.y && aligned > bestStrip.aligned)) {
      bestStrip = { buttons: sorted, aligned, y };
    }
  }
  return bestStrip?.buttons ?? [];
}

/**
 * Extracts ordered column headers from a table, grid, or outline's raw children
 * (directly, as macOS `AXOutline` lists `AXColumn` at the end, or inside a
 * visible header `group`/`row`). When `AXColumn` nodes carry bounds without
 * titles, aligns them with visible header buttons (`NSTableHeaderView` sort
 * buttons), ranking vertical overlap ahead of group membership; when `AXColumn`
 * nodes are pruned or lack bounds/names, recovers headers from the aligned
 * header button strip immediately above the data rows.
 */
function extractColumnHeaders(children: readonly RawNode[], isConcealed: (entry: RawNode) => boolean): readonly ColumnHeader[] {
  const rowSummary = dataRowBoundsSummary(children, isConcealed);
  const headers: ExtractedColumnHeader[] = [];
  for (const child of children) {
    if (COLUMN_HEADER_ROLES.has(child.role)) {
      headers.push(toColumnHeader(child, isConcealed, rowSummary.minRowTop));
    } else if (isHeaderContainer(child) && !isConcealed(child)) {
      collectHeaderNodes(child, headers, isConcealed, rowSummary.minRowTop);
    }
  }
  const buttons = collectHeaderButtons(children, isConcealed, rowSummary.minRowBottom);
  const stripButtons = buttons.length > 0 ? headersFromButtons(buttons, rowSummary) : [];
  const validatedStripSet = new Set(stripButtons);
  if (buttons.length > 0 && headers.some((header) => header.name === undefined && hasHorizontalSpan(header.bounds))) {
    for (let index = 0; index < headers.length; index += 1) {
      const header = headers[index]!;
      if (header.name !== undefined || !hasHorizontalSpan(header.bounds)) continue;
      const left = header.bounds.x;
      const right = left + header.bounds.width;
      const headerBottom = header.bounds.height > 0 ? header.bounds.y + header.bounds.height : undefined;
      let bestVerticalOverlap = -1;
      let bestDistance = Number.POSITIVE_INFINITY;
      let bestHorizontalOverlap = 0;
      let bestName: string | undefined;
      for (const button of buttons) {
        if (headerBottom !== undefined && button.bounds.y >= headerBottom) continue;
        const horizontalOverlap = Math.min(right, button.bounds.x + button.bounds.width) - Math.max(left, button.bounds.x);
        if (horizontalOverlap <= 0) continue;
        const verticalOverlap =
          headerBottom === undefined
            ? 0
            : Math.max(0, Math.min(headerBottom, button.bounds.y + button.bounds.height) - Math.max(header.bounds.y, button.bounds.y));
        // A button that does not vertically overlap the column header must belong to the validated cell-aligned header strip.
        if (verticalOverlap === 0 && !validatedStripSet.has(button)) continue;
        const distance = Math.abs(button.bounds.y - header.bounds.y);
        const better =
          bestName === undefined ||
          (verticalOverlap > 0 && bestVerticalOverlap <= 0) ||
          (verticalOverlap > 0 && bestVerticalOverlap > 0 && (horizontalOverlap > bestHorizontalOverlap || (horizontalOverlap === bestHorizontalOverlap && distance < bestDistance))) ||
          (verticalOverlap === 0 && bestVerticalOverlap === 0 && (distance < bestDistance || (distance === bestDistance && horizontalOverlap > bestHorizontalOverlap)));
        if (better) {
          bestVerticalOverlap = verticalOverlap;
          bestDistance = distance;
          bestHorizontalOverlap = horizontalOverlap;
          bestName = button.name;
        }
      }
      if (bestName !== undefined) headers[index] = { name: bestName, bounds: header.bounds };
    }
  }

  // Only after sibling header buttons had their chance, apply single-text fallback for unnamed columns (e.g. UIA HeaderItem).
  for (let index = 0; index < headers.length; index += 1) {
    const header = headers[index]!;
    if (header.name === undefined && header.fallbackText !== undefined) {
      headers[index] = { name: header.fallbackText, bounds: header.bounds };
    }
  }

  const strip: readonly ColumnHeader[] = stripButtons.map((button) => ({ name: button.name, bounds: button.bounds }));
  if (headers.length === 0 || !headers.some((header) => header.name !== undefined)) {
    return strip;
  }

  // Partial interactive pruning: merge strip buttons covering pruned AXColumns in horizontal column order.
  if (strip.length > 0 && headers.some((header) => hasHorizontalSpan(header.bounds))) {
    const merged: ColumnHeader[] = [...headers];
    for (const entry of strip) {
      if (!hasHorizontalSpan(entry.bounds)) continue;
      const left = entry.bounds.x;
      const right = left + entry.bounds.width;
      const overlapsExisting = merged.some(
        (existing) =>
          hasHorizontalSpan(existing.bounds) &&
          Math.min(right, existing.bounds.x + existing.bounds.width) - Math.max(left, existing.bounds.x) > 0,
      );
      if (overlapsExisting) continue;
      const insertAt = merged.findIndex((existing) => hasHorizontalSpan(existing.bounds) && existing.bounds.x > left);
      if (insertAt === -1) merged.push(entry);
      else merged.splice(insertAt, 0, entry);
    }
    return merged;
  }

  return headers;
}

/**
 * Maps a row or outline item's direct cell children to their column header
 * names: by largest horizontal bounds overlap covering at least half the cell's
 * width when both carry positive width (skipping multi-column spanning cells),
 * then falling back to column index for cells where at least one side lacks
 * bounds whenever cell count equals header count and geometric matches agree
 * with positional indices.
 */
function mapRowCells(children: readonly RawNode[], columns: readonly ColumnHeader[]): ReadonlyMap<RawNode, string> {
  const matched = new Map<RawNode, string>();
  const candidates = children.filter((child) => !NON_CELL_ROLES.has(child.role));
  if (candidates.length === 0) return matched;

  const matchedColumnIndex = new Map<number, number>();
  if (columns.some((column) => hasHorizontalSpan(column.bounds))) {
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index]!;
      if (!hasHorizontalSpan(candidate.bounds)) continue;
      const left = candidate.bounds.x;
      const right = left + candidate.bounds.width;
      let bestOverlap = 0;
      let secondOverlap = 0;
      let coveredColumns = 0;
      let bestColumnIndex: number | undefined;
      for (let colIndex = 0; colIndex < columns.length; colIndex += 1) {
        const column = columns[colIndex]!;
        if (!hasHorizontalSpan(column.bounds)) continue;
        const overlap = Math.min(right, column.bounds.x + column.bounds.width) - Math.max(left, column.bounds.x);
        if (overlap <= 0) continue;
        if (overlap >= column.bounds.width * 0.5) coveredColumns += 1;
        if (overlap > bestOverlap) {
          secondOverlap = bestOverlap;
          bestOverlap = overlap;
          bestColumnIndex = colIndex;
        } else if (overlap > secondOverlap) {
          secondOverlap = overlap;
        }
      }
      if (
        bestColumnIndex !== undefined &&
        coveredColumns <= 1 &&
        bestOverlap > candidate.bounds.width * 0.5 &&
        bestOverlap > secondOverlap
      ) {
        matchedColumnIndex.set(index, bestColumnIndex);
        const name = columns[bestColumnIndex]?.name;
        if (name !== undefined) matched.set(candidate, name);
      }
    }
  }

  if (candidates.length === columns.length) {
    let positionallyConsistent = true;
    for (const [cellIndex, colIndex] of matchedColumnIndex) {
      if (cellIndex !== colIndex) {
        positionallyConsistent = false;
        break;
      }
    }
    if (positionallyConsistent) {
      for (let index = 0; index < candidates.length; index += 1) {
        if (matchedColumnIndex.has(index)) continue;
        const candidate = candidates[index]!;
        const column = columns[index]!;
        // Both sides carry horizontal bounds and did not overlap: the cell sits outside this column.
        if (hasHorizontalSpan(candidate.bounds) && hasHorizontalSpan(column.bounds)) continue;
        if (column.name !== undefined) matched.set(candidate, column.name);
      }
    }
  }

  return matched;
}

type BoundedNode = RawNode & { readonly bounds: Rect };

/** Whether a node is a non-interactive static display leaf with a non-empty on-screen box. */
function isStaticSummaryChild(node: RawNode): node is BoundedNode {
  return (
    node.ref_id === undefined &&
    (node.available_actions?.length ?? 0) === 0 &&
    (node.children?.length ?? 0) === 0 &&
    (node.children_count ?? 0) === 0 &&
    (node.elided ?? 0) === 0 &&
    node.subtree_truncated !== true &&
    (TEXT_ROLES.has(node.role) || node.role === 'image') &&
    node.bounds !== undefined &&
    node.bounds.width > 0 &&
    node.bounds.height > 0
  );
}

/** RTL script characters (Hebrew, Arabic, Syriac, Thaana, NKo) used to recognize intentional single-row RTL layouts. */
const RTL_SCRIPT = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;

/** Vertical midpoint of a rectangle. */
function centerY(rect: Rect): number {
  return rect.y + rect.height / 2;
}

/** Whether two boxes share one visual row (comparable height, at least half the shorter height overlaps vertically, and aligned midpoints). */
function sameVisualRow(a: Rect, b: Rect): boolean {
  const minHeight = Math.min(a.height, b.height);
  const maxHeight = Math.max(a.height, b.height);
  if (maxHeight > minHeight * 2) return false;
  const overlap = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return overlap >= minHeight * 0.5 && Math.abs(centerY(a) - centerY(b)) <= minHeight * 0.5;
}

/** Whether two boxes share one vertical column (horizontal overlap at least half the narrower box's width). */
function sameVisualColumn(a: Rect, b: Rect): boolean {
  const overlap = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  return overlap >= Math.min(a.width, b.width) * 0.5;
}

/** Whether bounded children already sit in top-to-bottom, left-to-right visual reading order. */
function isVisualReadingOrder(nodes: readonly BoundedNode[]): boolean {
  for (let index = 1; index < nodes.length; index += 1) {
    const prev = nodes[index - 1]!.bounds;
    const curr = nodes[index]!.bounds;
    if (sameVisualRow(prev, curr)) {
      if (curr.x < prev.x) return false;
    } else if (centerY(curr) < centerY(prev)) {
      return false;
    }
  }
  return true;
}

/** Whether bounded children already sit in top-to-bottom, right-to-left visual reading order (RTL locales). */
function isRtlReadingOrder(nodes: readonly BoundedNode[]): boolean {
  let rows = 1;
  let hasRtlText = false;
  for (let index = 0; index < nodes.length; index += 1) {
    const text = shownText(nodes[index]!);
    if (text !== undefined && RTL_SCRIPT.test(text)) hasRtlText = true;
    if (index === 0) continue;
    const prev = nodes[index - 1]!.bounds;
    const curr = nodes[index]!.bounds;
    if (sameVisualRow(prev, curr)) {
      if (curr.x > prev.x) return false;
    } else if (centerY(curr) < centerY(prev)) {
      return false;
    } else {
      rows += 1;
    }
  }
  return hasRtlText || rows >= 2;
}

/** Whether bounded children already sit in top-to-bottom, left-to-right column-major order (e.g. stat tiles or multi-column text). */
function isColumnMajorOrder(nodes: readonly BoundedNode[]): boolean {
  let columnLeft = nodes[0]!.bounds.x;
  let columnRight = columnLeft + nodes[0]!.bounds.width;
  for (let index = 1; index < nodes.length; index += 1) {
    const prev = nodes[index - 1]!.bounds;
    const curr = nodes[index]!.bounds;
    if (sameVisualColumn(prev, curr)) {
      if (centerY(curr) < centerY(prev)) return false;
      columnLeft = Math.min(columnLeft, curr.x);
      columnRight = Math.max(columnRight, curr.x + curr.width);
    } else if (curr.x >= columnRight - 2 || (curr.x > columnLeft && curr.x > prev.x)) {
      columnLeft = curr.x;
      columnRight = curr.x + curr.width;
    } else {
      return false;
    }
  }
  return true;
}

/**
 * Reorders a non-interactive static-text summary group into top-to-bottom,
 * left-to-right visual reading order when accessibility order scrambles labels
 * and values (such as Activity Monitor's CPU footer). Text nodes alone decide
 * whether reordering is needed and form the visual row bands so a tall icon or
 * heading cannot collapse multiple rows together. Leaves interactive
 * containers, non-leaf headings, unbounded children, and already-ordered
 * (LTR row, RTL row, or column-major) groups untouched.
 */
function orderStaticSummaryChildren(nodes: readonly RawNode[]): readonly RawNode[] {
  if (nodes.length < 2) return nodes;
  const texts: { readonly node: BoundedNode; readonly index: number }[] = [];
  const images: { readonly node: BoundedNode; readonly index: number }[] = [];
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index]!;
    if (!isStaticSummaryChild(node)) return nodes;
    if (TEXT_ROLES.has(node.role)) texts.push({ node, index });
    else images.push({ node, index });
  }
  const textNodes = texts.map((entry) => entry.node);
  if (texts.length < 2 || isVisualReadingOrder(textNodes) || isRtlReadingOrder(textNodes) || isColumnMajorOrder(textNodes)) {
    return nodes;
  }

  const byY = texts.toSorted(
    (a, b) => centerY(a.node.bounds) - centerY(b.node.bounds) || a.node.bounds.x - b.node.bounds.x || a.index - b.index,
  );
  const textBands: { readonly anchor: Rect; readonly items: { readonly node: BoundedNode; readonly index: number }[] }[] = [];
  for (const entry of byY) {
    const band = textBands.findLast((candidate) => sameVisualRow(candidate.anchor, entry.node.bounds));
    if (band !== undefined) {
      band.items.push(entry);
    } else {
      textBands.push({ anchor: entry.node.bounds, items: [entry] });
    }
  }
  const standaloneImages: { readonly node: BoundedNode; readonly index: number }[] = [];
  for (const image of images) {
    const rowBand = textBands.find((band) => sameVisualRow(band.anchor, image.node.bounds));
    if (rowBand !== undefined) rowBand.items.push(image);
    else standaloneImages.push(image);
  }
  const orderedBands = [
    ...textBands.map((band) => {
      const sorted = band.items.toSorted(
        (a, b) => a.node.bounds.x - b.node.bounds.x || a.node.bounds.y - b.node.bounds.y || a.index - b.index,
      );
      return {
        y: Math.min(...sorted.map((entry) => entry.node.bounds.y)),
        x: sorted[0]!.node.bounds.x,
        index: sorted[0]!.index,
        nodes: sorted.map((entry) => entry.node),
      };
    }),
    ...standaloneImages.map((entry) => ({
      y: entry.node.bounds.y,
      x: entry.node.bounds.x,
      index: entry.index,
      nodes: [entry.node],
    })),
  ].toSorted((a, b) => a.y - b.y || a.x - b.x || a.index - b.index);
  return orderedBands.flatMap((band) => band.nodes);
}
