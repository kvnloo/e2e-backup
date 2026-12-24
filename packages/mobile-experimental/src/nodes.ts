import type { ScrollDirection, SemanticNode, ViewportSize } from '@e2e-dev/core/engine';
import type { MobilePlatform } from './options.ts';
import { contains, type ScrollBox } from './support.ts';
import type { Point, RawNode, Rect } from './wire.ts';

export interface ProjectedNode {
  readonly id: string;
  readonly kind: string;
  readonly raw: RawNode;
  readonly node: SemanticNode;
  readonly parent: ProjectedNode | undefined;
  readonly onKeyboard: boolean;
}

export interface ProjectedSnapshot {
  readonly roots: readonly SemanticNode[];
  readonly index: readonly ProjectedNode[];
  readonly viewport: ViewportSize;
}

const ROLE_MAP: Readonly<Record<string, string>> = {
  button: 'button',
  link: 'link',
  'text-field': 'textbox',
  textfield: 'textbox',
  'search-field': 'textbox',
  'text-view': 'textbox',
  'edit-text': 'textbox',
  'secure-text-field': 'textbox',
  securetextfield: 'textbox',
  switch: 'switch',
  toggle: 'switch',
  checkbox: 'checkbox',
  'check-box': 'checkbox',
  slider: 'slider',
  image: 'image',
  'image-view': 'image',
  'static-text': 'text',
  text: 'text',
  cell: 'listitem',
  'list-item': 'listitem',
  'table-cell': 'listitem',
  'collection-cell': 'listitem',
  tab: 'tab',
  'tab-bar-item': 'tab',
  'tab-bar-button': 'tab',
  'tab-bar': 'tablist',
  'tab-group': 'tablist',
  'segmented-control': 'tablist',
  menu: 'menu',
  'menu-bar': 'menubar',
  'menu-item': 'menuitem',
  'menu-bar-item': 'menuitem',
  'menu-button': 'menuitem',
  toolbar: 'toolbar',
  'radio-group': 'radiogroup',
  'radio-button': 'radio',
  stepper: 'spinbutton',
  'table-row': 'row',
  alert: 'alert',
  dialog: 'dialog',
  sheet: 'dialog',
  'action-sheet': 'dialog',
  heading: 'heading',
  header: 'heading',
  'navigation-bar': 'navigation',
  'activity-indicator': 'status',
  'progress-indicator': 'progressbar',
};

const SECURE_KINDS = new Set(['secure-text-field', 'securetextfield', 'password-field']);
const TEXT_INPUT_ROLES = new Set(['textbox', 'searchbox', 'combobox']);

export function mayTakeText(node: SemanticNode): boolean {
  if (node.role === undefined) return false;
  if (TEXT_INPUT_ROLES.has(node.role)) return true;
  if (node.role !== 'other') return false;
  if (node.value !== undefined) return true;
  const children = node.children ?? [];
  return children.length > 0 && children.every((child) => child.role === 'text' && child.children === undefined);
}

const FIELD_ROLES: ReadonlySet<string> = new Set(['textbox', 'searchbox']);

export function withEmptyState(node: SemanticNode): SemanticNode {
  if (node.states?.secure === true) return node;
  return { ...node, states: { ...node.states, empty: !holdsContent(node) } };
}

function holdsContent(node: SemanticNode): boolean {
  if (node.states?.secure === true) return false;
  if (node.role !== undefined && FIELD_ROLES.has(node.role)) return (node.value ?? '') !== '';
  return (node.text ?? '').trim() !== '' || (node.value ?? '').trim() !== '' || (node.children ?? []).some(holdsContent);
}

const CHECKABLE_ROLES = new Set(['switch', 'checkbox']);
const CHECKED_VALUES = new Set(['1', 'on', 'true', 'checked', 'selected']);
const UNCHECKED_VALUES = new Set(['0', 'off', 'false', 'unchecked']);

export function rectOf({ rect }: RawNode): Rect | undefined {
  return rect.x === 0 && rect.y === 0 && rect.width === 0 && rect.height === 0 ? undefined : rect;
}

function drawnKeyboard(nodes: readonly RawNode[], screen: ViewportSize): Rect[] {
  return nodes.flatMap(({ onKeyboard, invisible, rect }) => {
    if (!onKeyboard || invisible || rect.width <= 0 || rect.height <= 0) return [];
    return rect.x < screen.width && rect.x + rect.width > 0 && rect.y < screen.height && rect.y + rect.height > 0 ? [rect] : [];
  });
}

export function keyboardOnScreen(nodes: readonly RawNode[], screen: ViewportSize): boolean {
  return drawnKeyboard(nodes, screen).length > 0;
}

export function keyboardBand(nodes: readonly RawNode[], screen: ViewportSize): Rect | undefined {
  const drawn = drawnKeyboard(nodes, screen);
  if (drawn.length === 0) return undefined;
  const x = Math.min(...drawn.map((rect) => rect.x));
  const y = Math.min(...drawn.map((rect) => rect.y));
  const right = Math.max(...drawn.map((rect) => rect.x + rect.width));
  const bottom = Math.max(screen.height, ...drawn.map((rect) => rect.y + rect.height));
  return { x, y, width: right - x, height: bottom - y };
}

const REACT_NATIVE_ROLE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  alert: 'alert',
  checkbox: 'checkbox',
  'combo box': 'combobox',
  menu: 'menu',
  'menu bar': 'menubar',
  'menu item': 'menuitem',
  'progress bar': 'progressbar',
  'radio button': 'radio',
  'radio group': 'radiogroup',
  'scroll bar': 'scrollbar',
  'spin button': 'spinbutton',
  switch: 'switch',
  tab: 'tab',
  'tab list': 'tablist',
  timer: 'timer',
  'tool bar': 'toolbar',
};

const REACT_NATIVE_STATE_WORDS: Readonly<Record<string, { readonly checked?: boolean; readonly expanded?: boolean }>> = {
  checked: { checked: true },
  unchecked: { checked: false },
  expanded: { expanded: true },
  collapsed: { expanded: false },
};

const REACT_NATIVE_LOOSE_STATE_WORDS = new Set(['mixed', 'busy']);

interface ReactNativeValue {
  readonly role: string;
  readonly states: { readonly checked?: boolean; readonly expanded?: boolean };
  readonly value: string | undefined;
}

function reactNativeValue(value: string | undefined): ReactNativeValue | undefined {
  if (value === undefined) return undefined;
  const parts = value.split(', ');
  const role = REACT_NATIVE_ROLE_DESCRIPTIONS[parts[0]?.toLowerCase() ?? ''];
  if (role === undefined) return undefined;
  const states: { checked?: boolean; expanded?: boolean } = {};
  const rest: string[] = [];
  let position = 1;
  for (; position < parts.length; position += 1) {
    const word = parts[position]?.toLowerCase() ?? '';
    const state = REACT_NATIVE_STATE_WORDS[word];
    if (state !== undefined) {
      Object.assign(states, state);
      continue;
    }
    if (REACT_NATIVE_LOOSE_STATE_WORDS.has(word)) {
      rest.push(parts[position] as string);
      continue;
    }
    break;
  }
  rest.push(...parts.slice(position));
  return { role, states, value: rest.length === 0 ? undefined : rest.join(', ') };
}

const ANDROID_ROLE_MAP: Readonly<Record<string, string>> = {
  'text-view': 'text',
  'edit-text': 'textbox',
  'auto-complete-text-view': 'textbox',
  'text-input-edit-text': 'textbox',
  'search-view': 'textbox',
  button: 'button',
  'image-button': 'button',
  'material-button': 'button',
  'image-view': 'image',
  switch: 'switch',
  'switch-compat': 'switch',
  'switch-material': 'switch',
  'toggle-button': 'switch',
  'check-box': 'checkbox',
  'material-check-box': 'checkbox',
  'radio-button': 'radio',
  'seek-bar': 'slider',
  slider: 'slider',
  spinner: 'combobox',
  'progress-bar': 'progressbar',
  'radio-group': 'radiogroup',
  'number-picker': 'spinbutton',
  toolbar: 'toolbar',
  'tab-layout': 'tablist',
  'tab-widget': 'tablist',
  'bottom-navigation-view': 'tablist',
  'tab-layout$tab-view': 'tab',
  'bottom-navigation-item-view': 'tab',
  'web-view': 'document',
  'recycler-view': 'list',
  'list-view': 'list',
  'abs-list-view': 'list',
  'grid-view': 'list',
  'scroll-view': 'group',
  'view-group': 'group',
  view: 'group',
  'compose-view': 'group',
  'view-factory-holder': 'group',
  'card-view': 'group',
};

const ANDROID_TITLE_IDS = [':id/collapsing_toolbar', ':id/action_bar', ':id/toolbar'];

function kindOf(raw: RawNode): string {
  return normalizeKind(raw.role);
}

function isAndroidClass(role: string): boolean {
  return role.includes('.');
}

function elementType(type: string): string {
  return type.replace(/^XCUIElementType(?=[A-Z])/, '');
}

const KIND_CACHE_LIMIT = 1024;
const normalizedKinds = new Map<string, string>();

function normalizeKind(type: string): string {
  const kept = normalizedKinds.get(type);
  if (kept !== undefined) return kept;
  const kind = elementType(type.slice(type.lastIndexOf('.') + 1))
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replaceAll(/[\s_]+/g, '-')
    .toLowerCase();
  if (normalizedKinds.size < KIND_CACHE_LIMIT) normalizedKinds.set(type, kind);
  return kind;
}

const TAB_CONTAINER_KINDS = new Set(['tab-bar', 'segmented-control']);

function roleOf(kind: string, android: boolean, parentKind: string | undefined): string | undefined {
  if (kind === '') return undefined;
  if (android) return ANDROID_ROLE_MAP[kind] ?? (kind.endsWith('layout') ? 'group' : kind);
  if (kind === 'button' && parentKind !== undefined && TAB_CONTAINER_KINDS.has(parentKind)) return 'tab';
  return ROLE_MAP[kind] ?? kind;
}

function containerKind(parent: ProjectedNode | undefined): string | undefined {
  let node = parent;
  while (node?.kind === 'other') node = node.parent;
  return node?.kind;
}

function describedRole(source: RawNode, echoesLink: boolean): string | undefined {
  if (source.heading) return 'heading';
  if (source.roleDescription === undefined) return undefined;
  if (describesLink(source)) return echoesLink ? undefined : 'link';
  return REACT_NATIVE_ROLE_DESCRIPTIONS[source.roleDescription.toLowerCase()];
}

function describesLink(node: RawNode): boolean {
  return node.roleDescription?.toLowerCase() === 'link';
}

function echoedLinks(raw: readonly RawNode[], parents: readonly (number | undefined)[]): ReadonlyMap<number, number> {
  const echoes = new Map<number, number>();
  raw.forEach((node, position) => {
    const parent = parents[position];
    if (parent === undefined || !describesLink(node) || kindOf(node) !== 'button') return;
    const text = raw[parent] as RawNode;
    const name = rawName(node);
    if (name !== undefined && describesLink(text) && nonEmpty(text.label) === name) echoes.set(position, parent);
  });
  return echoes;
}

function rawName(node: RawNode): string | undefined {
  return nonEmpty(node.contentDescription) ?? nonEmpty(node.label);
}

function showsHint(source: RawNode, android: boolean, editable: boolean): boolean {
  if (source.hintShowing) return true;
  if (android || !editable) return false;
  const placeholder = source.placeholder?.trim();
  return placeholder !== undefined && placeholder !== '' && source.value?.trim() === placeholder;
}

function foldedPlaceholder(
  source: RawNode,
  kids: readonly number[],
  raw: readonly RawNode[],
  children: ReadonlyMap<number, readonly number[]>,
): { label: string; placeholder: string; child: number } | undefined {
  if (kids.length !== 1) return undefined;
  const child = kids[0] as number;
  const text = raw[child] as RawNode;
  if (children.has(child)) return undefined;
  const placeholder = nonEmpty(text.label);
  const label = source.label;
  if (kindOf(text) !== 'static-text' || placeholder === undefined || label === undefined) return undefined;
  if (!label.endsWith(`, ${placeholder}`) || label.length === placeholder.length + 2) return undefined;
  return { label: label.slice(0, -(placeholder.length + 2)), placeholder, child };
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
}

function nodeAttributes(
  source: RawNode,
  android: boolean,
  projected: { readonly identifier: string | undefined; readonly placeholder: string | undefined },
): Record<string, string> | undefined {
  const contentDescription = android ? nonEmpty(source.contentDescription) : undefined;
  const ownText = source.hintShowing ? undefined : nonEmpty(source.label);
  const label = android ? (contentDescription ?? ownText) : nonEmpty(source.label);
  const type = nonEmpty(elementType(source.role));
  const attributes: Record<string, string> = {};
  if (label !== undefined) attributes.label = label;
  if (projected.identifier !== undefined) attributes['resource-id'] = projected.identifier;
  if (type !== undefined) attributes.class = type;
  if (contentDescription !== undefined) attributes['content-desc'] = contentDescription;
  if (projected.placeholder !== undefined) attributes.placeholder = projected.placeholder;
  return Object.keys(attributes).length === 0 ? undefined : attributes;
}

function editableRole(role: string | undefined, editable: boolean | undefined): string | undefined {
  if (editable !== true) return role;
  return role !== undefined && TEXT_INPUT_ROLES.has(role) ? role : 'textbox';
}

function readOnlyState(role: string | undefined, editable: boolean | undefined, android: boolean): boolean | undefined {
  if (!android || editable === undefined) return undefined;
  if (role === 'combobox') return editable ? false : undefined;
  if (role !== 'textbox' && role !== 'searchbox') return undefined;
  return !editable;
}

function checkedOf(role: string | undefined, value: string | undefined): boolean | undefined {
  if (role === undefined || !CHECKABLE_ROLES.has(role) || value === undefined) return undefined;
  const lowered = value.trim().toLowerCase();
  if (CHECKED_VALUES.has(lowered)) return true;
  if (UNCHECKED_VALUES.has(lowered)) return false;
  return undefined;
}

function parentPositions(raw: readonly RawNode[]): (number | undefined)[] {
  const open: number[] = [];
  return raw.map(({ depth }, position) => {
    while (open.length > 0 && (raw[open.at(-1) as number] as RawNode).depth >= depth) open.pop();
    const parent = open.at(-1);
    open.push(position);
    return parent;
  });
}

const SYSTEM_UI_PACKAGE = 'com.android.systemui';
const SYSTEM_BAR_MAX_SHARE = 0.25;
const SYSTEM_BAR_MIN_WIDTH_SHARE = 0.9;
const STATUS_ICON_BAND_SHARE = 0.08;
const STATUS_ICON_MAX_WIDTH_SHARE = 0.5;
const STATUS_ICON_KINDS: ReadonlySet<string> = new Set(['text-view', 'image-view', 'frame-layout', 'linear-layout', 'view', 'view-group']);

function isSystemBar(node: RawNode, screen: ViewportSize, displayOnly: () => boolean): boolean {
  const rect = rectOf(node);
  if (node.bundleId !== SYSTEM_UI_PACKAGE || rect === undefined) return false;
  const { y, width, height } = rect;
  const band = screen.height * STATUS_ICON_BAND_SHARE;
  const inEdgeBand = y + height <= band || y >= screen.height - band;
  if (inEdgeBand && width < screen.width * STATUS_ICON_MAX_WIDTH_SHARE && displayOnly()) return true;
  if (height >= screen.height * SYSTEM_BAR_MAX_SHARE || width < screen.width * SYSTEM_BAR_MIN_WIDTH_SHARE) return false;
  return y <= 0 || y + height >= screen.height - 1e-6;
}

function underKeyboard(rect: Rect | undefined, keyboard: Rect | undefined): boolean {
  if (rect === undefined || keyboard === undefined) return false;
  const x = rect.x + rect.width / 2;
  const y = rect.y + rect.height / 2;
  return x >= keyboard.x && x <= keyboard.x + keyboard.width && y >= keyboard.y && y <= keyboard.y + keyboard.height;
}

type MutableNode = { -readonly [Key in keyof SemanticNode]: SemanticNode[Key] };
type NodeStates = NonNullable<SemanticNode['states']>;
type MutableStates = { -readonly [Key in keyof NodeStates]: NodeStates[Key] };

export function projectSnapshot(
  raw: readonly RawNode[],
  options: {
    readonly mintId: () => string;
    readonly viewport: ViewportSize;
    readonly keyboard?: Rect | undefined;
  },
): ProjectedSnapshot {
  const { viewport } = options;
  const parents = parentPositions(raw);
  const echoes = echoedLinks(raw, parents);
  const echoedTexts = new Set(echoes.values());
  const children = new Map<number, number[]>();
  const roots: number[] = [];
  parents.forEach((parent, position) => {
    if (parent === undefined) {
      roots.push(position);
      return;
    }
    const siblings = children.get(parent);
    if (siblings === undefined) children.set(parent, [position]);
    else siblings.push(position);
  });

  const index: ProjectedNode[] = [];
  const build = (position: number, parent: ProjectedNode | undefined, parentOnKeyboard: boolean): SemanticNode => {
    const source = raw[position] as RawNode;
    const id = options.mintId();
    const kind = kindOf(source);
    const onKeyboard = parentOnKeyboard || source.onKeyboard;
    const rect = rectOf(source);
    const android = isAndroidClass(source.role);
    const spelled = android || kind !== 'other' ? undefined : reactNativeValue(source.value);
    const role = editableRole(spelled?.role ?? describedRole(source, echoedTexts.has(position)) ?? roleOf(kind, android, containerKind(parent)), source.editable);
    const editable = source.editable === true || (role !== undefined && TEXT_INPUT_ROLES.has(role));
    const fieldValue = spelled === undefined ? source.value : spelled.value;
    const value = showsHint(source, android, editable) ? '' : fieldValue;
    const secure = SECURE_KINDS.has(kind) || source.secure;
    const checked = spelled?.states.checked ?? (source.checked === 'mixed' ? undefined : source.checked ?? checkedOf(role, value));
    const identifier = nonEmpty(source.identifier);
    const kids = children.get(position) ?? [];
    const blank = editable && !secure && (value === undefined || value === '') && nonEmpty(source.placeholder) === undefined;
    const folded = !android && blank ? foldedPlaceholder(source, kids, raw, children) : undefined;
    const label = folded === undefined ? nonEmpty(source.label) : folded.label;
    const name = nonEmpty(source.contentDescription) ?? label;
    const placeholder = folded?.placeholder ?? nonEmpty(source.placeholder);
    const attributes = nodeAttributes(source, android, { identifier, placeholder });
    const projected: { node: SemanticNode | undefined } = { node: undefined };
    const entry: ProjectedNode = {
      id,
      kind,
      raw: source,
      parent,
      onKeyboard,
      get node(): SemanticNode {
        return projected.node as SemanticNode;
      },
    };
    index.push(entry);
    const childNodes = kids.filter((child) => child !== folded?.child).map((child) => build(child, entry, onKeyboard));
    const covered = !onKeyboard && !source.focused && underKeyboard(rect, options.keyboard) && childNodes.every((child) => child.states?.hidden === true);
    const echoedText = echoes.get(position);
    const disabled = !source.enabled || (echoedText !== undefined && !(raw[echoedText] as RawNode).enabled);
    const states: MutableStates = {};
    if (disabled) states.disabled = true;
    if (source.selected) states.selected = true;
    if (source.focused) states.focused = true;
    if (source.invisible || covered) states.hidden = true;
    if (secure) states.secure = true;
    if (checked !== undefined) states.checked = checked;
    if (spelled?.states.expanded !== undefined) states.expanded = spelled.states.expanded;
    const readonly = readOnlyState(role, source.editable, android);
    if (readonly !== undefined) states.readonly = readonly;
    const node: MutableNode = { ref: { id, revision: '' } };
    if (role !== undefined) node.role = role;
    if (name !== undefined) node.name = name;
    if (label !== undefined) node.text = label;
    const echoesLabel = android && !editable && value === source.label;
    if (!secure && value !== undefined && value !== '' && !echoesLabel) node.value = value;
    if (secure) node.inputPurpose = 'password';
    if (Object.keys(states).length > 0) node.states = states;
    if (attributes !== undefined) node.attributes = attributes;
    if (identifier !== undefined) node.testId = identifier;
    if (rect !== undefined) node.rect = { ...rect };
    if (identifier !== undefined) node.selector = `id=${quoteTerm(identifier)}`;
    if (childNodes.length > 0) node.children = childNodes;
    projected.node = node;
    return node;
  };
  const displayOnly = (position: number): boolean => {
    const node = raw[position] as RawNode;
    if (node.editable === true || !STATUS_ICON_KINDS.has(kindOf(node))) return false;
    return (children.get(position) ?? []).every(displayOnly);
  };
  const rootNodes = roots
    .filter((position) => !isSystemBar(raw[position] as RawNode, viewport, () => displayOnly(position)))
    .map((position) => build(position, undefined, false));
  return { roots: rootNodes, index, viewport };
}

function quoteTerm(value: string): string {
  return /[\s"]/.test(value) ? JSON.stringify(value) : value;
}

export const ROOT_ID = 'root';

export function screenRoot(roots: readonly SemanticNode[], viewport: ViewportSize): SemanticNode {
  return {
    ref: { id: ROOT_ID, revision: '' },
    role: 'screen',
    rect: { x: 0, y: 0, width: viewport.width, height: viewport.height },
    ...(roots.length === 0 ? {} : { children: roots }),
  };
}

export function screenTitle(snapshot: ProjectedSnapshot, platform: MobilePlatform): string | undefined {
  const textOf = (value: string | undefined): string | undefined => (value === undefined || value.trim() === '' ? undefined : value);
  const bar =
    snapshot.index.find((entry) => entry.kind === 'navigation-bar') ??
    snapshot.index.find((entry) => ANDROID_TITLE_IDS.some((suffix) => entry.raw.identifier?.endsWith(suffix) === true));
  if (bar === undefined) return platform === 'ios' ? titleHeading(snapshot)?.raw.label : undefined;
  if (bar.kind === 'navigation-bar') {
    const identifier = textOf(bar.raw.identifier);
    const shown =
      identifier !== undefined &&
      snapshot.index.some((entry) => (entry.node.role === 'text' || entry.node.role === 'heading') && entry.raw.label === identifier && isWithin(entry, bar));
    return shown ? identifier : undefined;
  }
  const label = textOf(bar.raw.label);
  if (label !== undefined) return label;
  const text = snapshot.index.find((entry) => (entry.node.role === 'text' || entry.node.role === 'heading') && textOf(entry.raw.label) !== undefined && isWithin(entry, bar));
  return text?.raw.label;
}

function titleHeading(snapshot: ProjectedSnapshot): ProjectedNode | undefined {
  const { viewport } = snapshot;
  const first = snapshot.index.find((entry) => {
    const { label } = entry.raw;
    const rect = rectOf(entry.raw);
    return (
      entry.kind === 'heading' &&
      !isAndroidClass(entry.raw.role) &&
      label !== undefined &&
      label.trim() !== '' &&
      entry.node.states?.hidden !== true &&
      rect !== undefined &&
      rect.width > 0 &&
      rect.height > 0 &&
      rect.x < viewport.width &&
      rect.x + rect.width > 0 &&
      !insideWebView(entry)
    );
  });
  const top = first?.raw.rect.y;
  return top !== undefined && top >= 0 && top < viewport.height / 3 ? first : undefined;
}

function insideWebView(entry: ProjectedNode): boolean {
  for (let current = entry.parent; current !== undefined; current = current.parent) {
    if (current.kind === 'web-view') return true;
  }
  return false;
}

export function isWithin(entry: ProjectedNode, ancestor: ProjectedNode): boolean {
  for (let current = entry.parent; current !== undefined; current = current.parent) {
    if (current === ancestor) return true;
  }
  return false;
}

export function scrollBoxOf(entry: ProjectedNode | undefined): (ScrollBox & { readonly hittable: boolean }) | undefined {
  for (let current = entry; current !== undefined; current = current.parent) {
    const box = current.kind === HORIZONTAL_SCROLL_KIND ? undefined : scrollBox(current);
    if (box !== undefined) return box;
  }
  return undefined;
}

const HORIZONTAL_SCROLL_KIND = 'horizontal-scroll-view';

const SCROLL_KINDS: ReadonlySet<string> = new Set([
  'scroll-view',
  'horizontal-scroll-view',
  'nested-scroll-view',
  'table',
  'collection-view',
  'recycler-view',
  'list-view',
  'abs-list-view',
  'grid-view',
]);

function scrollBox(entry: ProjectedNode): (ScrollBox & { readonly hittable: boolean }) | undefined {
  const rect = entry.node.rect;
  const scrolls = SCROLL_KINDS.has(entry.kind) || entry.raw.scrollable;
  if (!scrolls || entry.node.states?.hidden === true) return undefined;
  if (rect === undefined || rect.width <= 0 || rect.height <= 0) return undefined;
  return { ...rect, hiddenAbove: entry.raw.hiddenAbove, hiddenBelow: entry.raw.hiddenBelow, hittable: entry.raw.hittable };
}

export function scrollBoxAt(index: readonly ProjectedNode[], point: Point, direction: ScrollDirection): ScrollBox | undefined {
  const vertical = direction === 'up' || direction === 'down';
  let found: ScrollBox | undefined;
  for (const entry of index) {
    const box = vertical && entry.kind === HORIZONTAL_SCROLL_KIND ? undefined : scrollBox(entry);
    if (box !== undefined && contains(box, point) && (found === undefined || box.width * box.height < found.width * found.height)) found = box;
  }
  return found;
}
