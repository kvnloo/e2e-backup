import type { MobilePlatform } from '../../src/options.ts';
import type { RawNode, RawSnapshot, Rect, ViewportSize } from '../../src/wire.ts';

export type NodeFixture = { readonly [Key in Exclude<keyof RawNode, 'index' | 'role'>]?: RawNode[Key] | undefined } & Pick<RawNode, 'role'>;

export type ScreenFixture = Partial<Omit<RawSnapshot, 'nodes'>> & { readonly nodes: readonly NodeFixture[] };

const NOWHERE: Rect = { x: 0, y: 0, width: 0, height: 0 };

export const PHONE: ViewportSize = { width: 390, height: 844 };

function onScreen({ x, y, width, height }: Rect, viewport: ViewportSize): boolean {
  const centre = { x: x + width / 2, y: y + height / 2 };
  return width > 0 && height > 0 && centre.x >= 0 && centre.x <= viewport.width && centre.y >= 0 && centre.y <= viewport.height;
}

export function rawNodes(fixtures: readonly NodeFixture[], viewport = PHONE): RawNode[] {
  return fixtures.map((fixture, index) => {
    const rect = fixture.rect ?? NOWHERE;
    const enabled = fixture.enabled ?? true;
    const invisible = fixture.invisible ?? false;
    const given = Object.fromEntries(Object.entries(fixture).filter(([, value]) => value !== undefined));
    return {
      index,
      depth: 0,
      rect,
      enabled,
      selected: false,
      focused: false,
      secure: false,
      hintShowing: false,
      heading: false,
      scrollable: false,
      hiddenAbove: false,
      hiddenBelow: false,
      hittable: enabled && !invisible && onScreen(rect, viewport),
      invisible,
      onKeyboard: false,
      ...given,
    } as RawNode;
  });
}

const ROW = 40;

function placed(fixtures: readonly NodeFixture[], viewport: ViewportSize): NodeFixture[] {
  return fixtures.map((fixture, index) => {
    if (fixture.rect !== undefined) return fixture;
    return { ...fixture, rect: (fixture.depth ?? 0) === 0 ? { x: 0, y: 0, ...viewport } : { x: 0, y: index * ROW, width: viewport.width, height: ROW } };
  });
}

export function screenOf({ nodes, viewport = PHONE, ...given }: ScreenFixture, platform: MobilePlatform = 'ios'): RawSnapshot {
  return {
    nodes: rawNodes(placed(nodes, viewport), viewport),
    viewport,
    scale: platform === 'ios' ? 3 : 2.625,
    unit: platform === 'ios' ? 'pt' : 'dp',
    orientation: 'portrait',
    keyboard: { state: 'absent' },
    truncated: false,
    warnings: [],
    captureMs: 0,
    ...given,
  };
}

const row = (y: number, height = 44): Rect => ({ x: 0, y, width: 390, height });

export const SETTINGS_ID = 'com.apple.Preferences';

export const SETTINGS_NODES: readonly NodeFixture[] = [
  { depth: 0, role: 'Application', label: 'Settings', rect: { x: 0, y: 0, ...PHONE } },
  { depth: 1, role: 'NavigationBar', label: 'General', identifier: 'General', rect: row(47) },
  { depth: 2, role: 'Button', label: 'Back', identifier: 'BackButton', rect: row(47) },
  { depth: 2, role: 'StaticText', label: 'General', rect: row(47) },
  { depth: 1, role: 'Cell', label: 'About', identifier: 'ABOUT', rect: row(120) },
  { depth: 2, role: 'StaticText', label: 'About', rect: row(120) },
  { depth: 1, role: 'Switch', label: 'Airplane Mode', value: '0', rect: row(170) },
  { depth: 1, role: 'TextField', label: 'Search', value: 'wifi', rect: row(220) },
  { depth: 1, role: 'SecureTextField', label: 'Password', secure: true, rect: row(270) },
  { depth: 1, role: 'Button', label: 'Hidden', invisible: true, enabled: false, rect: row(900) },
  { depth: 1, role: 'Cell', label: 'Scroller', rect: row(320, 400) },
];

export const SETTINGS_SNAPSHOT: ScreenFixture = { nodes: SETTINGS_NODES, appName: 'Settings', appBundleId: SETTINGS_ID };

export const ANDROID_APP_PACKAGE = 'dev.e2e.examples.maui';

export const ANDROID_ID_NODES: readonly NodeFixture[] = [
  { depth: 0, role: 'android.widget.FrameLayout', identifier: 'android:id/content', rect: { x: 0, y: 0, ...PHONE } },
  { depth: 1, role: 'android.view.ViewGroup', identifier: `${ANDROID_APP_PACKAGE}:id/form`, rect: row(100, 300) },
  { depth: 2, role: 'android.widget.EditText', identifier: `${ANDROID_APP_PACKAGE}:id/name`, label: 'Ada Lovelace', hintShowing: true, rect: row(120) },
  { depth: 2, role: 'android.widget.Button', identifier: `${ANDROID_APP_PACKAGE}:id/greet`, label: 'Greet', rect: row(180) },
  { depth: 1, role: 'android.widget.TextView', identifier: 'com.example.other:id/banner', label: 'Elsewhere', rect: row(420) },
  { depth: 1, role: 'android.widget.TextView', identifier: 'greeting', label: 'Hello, Ada!', rect: row(480) },
];

export const ANDROID_ID_SNAPSHOT: ScreenFixture = { nodes: ANDROID_ID_NODES, appName: 'with-maui', appBundleId: ANDROID_APP_PACKAGE };
