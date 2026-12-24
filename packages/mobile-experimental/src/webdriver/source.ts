import type { ViewportSize } from '@e2e-dev/core/engine';
import type { AndroidCoordinates, KeyboardInfo, Orientation, RawNode, RawSnapshot, Rect } from '../wire.ts';

interface XmlElement {
  readonly name: string;
  readonly depth: number;
  readonly attributes: Readonly<Record<string, string>>;
}

const MAX_SOURCE_LENGTH = 32 * 1024 * 1024;
const MAX_DEPTH = 512;
const MAX_NODES = 20_000;
const MAX_ATTRIBUTES = 128;

const NAMED_ENTITIES: Readonly<Record<string, string>> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decoded(text: string): string {
  if (!text.includes('&')) return text;
  return text.replaceAll(/&([^;&]*);?/g, (_, entity: string) => {
    const number = /^#(?:x([0-9a-fA-F]{1,6})|(\d{1,7}))$/.exec(entity);
    if (number === null) {
      const named = Object.hasOwn(NAMED_ENTITIES, entity) ? NAMED_ENTITIES[entity] : undefined;
      if (named === undefined) throw new Error('the page source uses an entity XML does not define');
      return named;
    }
    const code = number[1] === undefined ? Number(number[2]) : Number.parseInt(number[1], 16);
    return code > 0x10_ffff ? '\uFFFD' : String.fromCodePoint(code);
  });
}

const NAME = /[\p{L}_:][\p{L}\p{N}_:.$-]*/uy;
const ATTRIBUTE = /\s+([\p{L}_:][\p{L}\p{N}_:.$-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/uy;
const SKIPPED: readonly (readonly [string, string])[] = [['<!--', '-->'], ['<![CDATA[', ']]>'], ['<?', '?>']];
const TAG_END = /\s*(\/?)>/y;

function matchAt(pattern: RegExp, source: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(source);
}

function parseXml(source: string): { readonly elements: readonly XmlElement[]; readonly truncated: boolean } {
  if (source.length > MAX_SOURCE_LENGTH) throw new Error(`the page source is larger than ${MAX_SOURCE_LENGTH} characters`);
  const malformed = (): Error => new Error('the page source is not well-formed XML');
  const elements: XmlElement[] = [];
  const open: string[] = [];
  let truncated = false;
  let at = source.indexOf('<');
  const skipPast = (end: string): void => {
    const found = source.indexOf(end, at);
    if (found === -1) throw malformed();
    at = found + end.length;
  };
  while (at !== -1) {
    const ends = SKIPPED.find(([start]) => source.startsWith(start, at))?.[1];
    if (ends !== undefined) {
      skipPast(ends);
    } else if (source.startsWith('<!', at)) {
      throw new Error('the page source has a document type declaration, which is refused');
    } else if (source.startsWith('</', at)) {
      const name = matchAt(NAME, source, at + 2)?.[0];
      if (name === undefined || open.pop() !== name) throw malformed();
      skipPast('>');
    } else {
      const name = matchAt(NAME, source, at + 1)?.[0];
      if (name === undefined) throw malformed();
      at += 1 + name.length;
      const attributes: Record<string, string> = Object.create(null) as Record<string, string>;
      let count = 0;
      for (let attribute = matchAt(ATTRIBUTE, source, at); attribute !== null; attribute = matchAt(ATTRIBUTE, source, at)) {
        count += 1;
        if (count > MAX_ATTRIBUTES) throw new Error(`the page source has an element with more than ${MAX_ATTRIBUTES} attributes`);
        attributes[attribute[1] as string] = decoded(attribute[2] ?? attribute[3] ?? '');
        at = ATTRIBUTE.lastIndex;
      }
      const end = matchAt(TAG_END, source, at);
      if (end === null) throw malformed();
      at = TAG_END.lastIndex;
      if (open.length >= MAX_DEPTH) throw new Error(`the page source is nested deeper than ${MAX_DEPTH} levels`);
      if (elements.length < MAX_NODES) elements.push({ name, depth: open.length, attributes });
      else truncated = true;
      if (end[1] !== '/') open.push(name);
    }
    at = source.indexOf('<', at);
  }
  if (open.length > 0 || elements.length === 0) throw malformed();
  return { elements, truncated };
}

function nonEmpty(text: string | undefined): string | undefined {
  return text === undefined || text === '' ? undefined : text;
}

function whenDefined(fields: { readonly [Name in keyof RawNode]?: RawNode[Name] | undefined }): Partial<RawNode> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Partial<RawNode>;
}

const PLAIN_NODE = {
  selected: false,
  focused: false,
  secure: false,
  hintShowing: false,
  heading: false,
  scrollable: false,
  hiddenAbove: false,
  hiddenBelow: false,
  invisible: false,
  onKeyboard: false,
} as const satisfies Partial<RawNode>;

function centerIn(rect: Rect, box: Rect): boolean {
  const x = rect.x + rect.width / 2;
  const y = rect.y + rect.height / 2;
  return x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height;
}

type Unmarked = Omit<RawNode, 'hittable'>;

function withHittable(nodes: readonly Unmarked[], viewport: ViewportSize, keyboard: KeyboardInfo): RawNode[] {
  const screen = { x: 0, y: 0, ...viewport };
  return nodes.map((node) => {
    const underKeyboard = keyboard.state === 'visible' && !node.onKeyboard && keyboard.frame.height > 0 && centerIn(node.rect, keyboard.frame);
    const drawn = node.rect.width > 0 && node.rect.height > 0 && centerIn(node.rect, screen);
    return { ...node, hittable: node.enabled && !node.invisible && drawn && !underKeyboard };
  });
}

function orientationOf({ width, height }: ViewportSize): Orientation {
  return width > height ? 'landscape-left' : 'portrait';
}

/** What a screen dump leaves out, which its reader has to ask the device for. */
export interface ScreenFacts {
  /** The screen, in physical pixels on Android and in points on iOS. */
  readonly viewport: ViewportSize;
  /** Screenshot pixels per dp on Android, and per point on iOS. */
  readonly scale: number;
  readonly keyboard?: KeyboardInfo | undefined;
  /** The app in front, when the device names it. */
  readonly appBundleId?: string | undefined;
}

function iosRole(name: string): string {
  return name.replace(/^XCUIElementType(?=[A-Z])/, '');
}

function hasTrait(traits: string | undefined, trait: string): boolean {
  return traits?.split(',').some((each) => each.trim() === trait) === true;
}

const IOS_CHECKED: Readonly<Record<string, boolean>> = { '1': true, '0': false };
const IOS_CHECKABLE: ReadonlySet<string> = new Set(['Switch', 'Toggle', 'CheckBox']);
export const IOS_FIELDS: ReadonlySet<string> = new Set(['TextField', 'SecureTextField', 'SearchField', 'TextView']);

export function parseIosSource(source: string, facts: ScreenFacts): RawSnapshot {
  const { elements, truncated } = parseXml(source);
  const wrapped = elements[0]?.name === 'AppiumAUT' ? 1 : 0;
  let keyboardDepth: number | undefined;
  let frame: Rect | undefined;
  const nodes = elements.slice(wrapped).map(({ name, depth: nested, attributes: given }, index): Unmarked => {
    const depth = nested - wrapped;
    if (keyboardDepth !== undefined && depth <= keyboardDepth) keyboardDepth = undefined;
    const role = iosRole(nonEmpty(given['type']) ?? name);
    const [x, y, width, height] = ['x', 'y', 'width', 'height'].map((side) => Number(given[side] ?? 0) || 0) as [number, number, number, number];
    const rect = { x, y, width, height };
    const invisible = given['visible'] === 'false';
    if (role === 'Keyboard' && keyboardDepth === undefined) {
      keyboardDepth = depth;
      if (!invisible && height > 0 && y < facts.viewport.height) frame = rect;
    }
    const secure = role === 'SecureTextField';
    const label = nonEmpty(given['label']);
    const named = nonEmpty(given['name']);
    const value = secure ? undefined : nonEmpty(given['value']);
    const placeholder = nonEmpty(given['placeholderValue']);
    return {
      ...PLAIN_NODE,
      index,
      depth,
      role,
      rect,
      enabled: given['enabled'] !== 'false',
      selected: given['selected'] === undefined ? hasTrait(given['traits'], 'Selected') : given['selected'] === 'true',
      focused: given['focused'] === 'true',
      secure,
      hintShowing: IOS_FIELDS.has(role) && placeholder !== undefined && given['value'] === placeholder,
      heading: role === 'Heading' || /\bHeader\b/.test(given['traits'] ?? ''),
      invisible,
      onKeyboard: keyboardDepth !== undefined,
      ...whenDefined({
        label,
        value,
        identifier: named === label && role === 'StaticText' ? undefined : named,
        placeholder,
        checked: IOS_CHECKABLE.has(role) ? IOS_CHECKED[given['value'] ?? ''] : undefined,
      }),
    };
  });
  const app = nodes.find((node) => node.role === 'Application');
  const appName = app?.label ?? app?.identifier;
  const absent: KeyboardInfo = { state: truncated ? 'unknown' : 'absent' };
  const keyboard: KeyboardInfo = frame === undefined ? absent : { state: 'visible', frame };
  return {
    nodes: withHittable(nodes, facts.viewport, keyboard),
    viewport: facts.viewport,
    scale: facts.scale,
    unit: 'pt',
    orientation: orientationOf(facts.viewport),
    ...(appName === undefined ? {} : { appName }),
    ...(facts.appBundleId === undefined ? {} : { appBundleId: facts.appBundleId }),
    keyboard,
    truncated,
    warnings: [],
    captureMs: 0,
  };
}

const ANDROID_BOUNDS = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/;

function androidRect(bounds: string | undefined, scale: number): Rect {
  const match = ANDROID_BOUNDS.exec(bounds ?? '');
  if (match === null) return { x: 0, y: 0, width: 0, height: 0 };
  const [left, top, right, bottom] = match.slice(1).map((side) => Number(side) / scale) as [number, number, number, number];
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

function onDisplay(box: Rect, scale: number): Rect {
  return { x: box.x / scale, y: box.y / scale, width: box.width / scale, height: box.height / scale };
}

/** How `parseAndroidUiHierarchy` measures the screen. */
export interface AndroidHierarchyFacts extends ScreenFacts {
  /** The unit of the boxes it returns: `dp` by default, or the physical pixels the dump has. */
  readonly coordinates?: AndroidCoordinates | undefined;
}

/**
 * Reads an Android UI hierarchy, as `uiautomator dump` or an Appium server
 * writes it, into the snapshot a driver returns. Refuses a document type
 * declaration, and stops at 20,000 nodes with `truncated` set.
 */
export function parseAndroidUiHierarchy(xml: string, facts: AndroidHierarchyFacts): RawSnapshot {
  const { elements, truncated } = parseXml(xml);
  if (!(facts.scale > 0) || !Number.isFinite(facts.scale)) throw new Error('an Android UI hierarchy needs the pixels per dp of the screen it was read from');
  const px = facts.coordinates === 'px';
  const scale = px ? 1 : facts.scale;
  const wrapped = elements[0]?.name === 'hierarchy' ? 1 : 0;
  const app = facts.appBundleId ?? nonEmpty(elements[wrapped]?.attributes['package']);
  const nodes = elements.slice(wrapped).map(({ name, depth, attributes: given }, index): Unmarked => {
    const role = nonEmpty(given['class']) ?? (name === 'node' ? 'android.view.View' : name);
    const secure = given['password'] === 'true';
    const text = nonEmpty(given['text']);
    const description = nonEmpty(given['content-desc']);
    const placeholder = nonEmpty(given['hint']);
    const editable = /(?:EditText|AutoCompleteTextView)$/.test(role);
    const hintShowing = given['showing-hint'] === 'true' || (editable && placeholder !== undefined && text === placeholder);
    const label = secure ? description : (text ?? description);
    const owner = nonEmpty(given['package']);
    return {
      ...PLAIN_NODE,
      index,
      depth: depth - wrapped,
      role,
      rect: androidRect(given['bounds'], scale),
      enabled: given['enabled'] !== 'false',
      selected: given['selected'] === 'true',
      focused: given['focused'] === 'true',
      secure,
      editable,
      hintShowing,
      heading: given['heading'] === 'true',
      scrollable: given['scrollable'] === 'true',
      invisible: given['displayed'] === 'false',
      ...whenDefined({
        label,
        contentDescription: description === label ? undefined : description,
        value: editable && !secure && !hintShowing ? text : undefined,
        identifier: nonEmpty(given['resource-id']),
        placeholder,
        checked: given['checkable'] === 'true' ? given['checked'] === 'true' : undefined,
        bundleId: owner === app ? undefined : owner,
      }),
    };
  });
  const viewport = { width: facts.viewport.width / scale, height: facts.viewport.height / scale };
  const given = facts.keyboard ?? { state: 'unknown' };
  const keyboard: KeyboardInfo = given.state === 'visible' ? { state: 'visible', frame: onDisplay(given.frame, scale) } : given;
  return {
    nodes: withHittable(nodes, viewport, keyboard),
    viewport,
    scale: px ? 1 : facts.scale,
    unit: px ? 'px' : 'dp',
    orientation: orientationOf(viewport),
    ...(app === undefined ? {} : { appBundleId: app }),
    keyboard,
    truncated,
    warnings: [],
    captureMs: 0,
  };
}
