import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadNativeDriver } from '../../src/driver.ts';
import type { MobilePlatform } from '../../src/options.ts';
import { projectSnapshot, type ProjectedNode } from '../../src/nodes.ts';
import { compileSelector, type SelectorEngine } from '../../src/selector.ts';
import type { RawSnapshot } from '../../src/wire.ts';
import { PHONE, rawNodes, type NodeFixture } from '../helpers/screens.ts';

function addon(): SelectorEngine | undefined {
  try {
    return loadNativeDriver();
  } catch {
    return undefined;
  }
}

const driver = addon();
const engines: readonly (readonly [string, SelectorEngine | null])[] = [...(driver === undefined ? [] : [['the native driver', driver] as const]), ['the TypeScript port', null]];

function project({ nodes, viewport }: Pick<RawSnapshot, 'nodes' | 'viewport'>): readonly ProjectedNode[] {
  let counter = 0;
  return projectSnapshot(nodes, { mintId: () => `n${(counter += 1)}`, viewport }).index;
}

function form(nodes: readonly NodeFixture[]): readonly ProjectedNode[] {
  return project({ nodes: rawNodes(nodes), viewport: PHONE });
}

function captured(platform: MobilePlatform, scenario: string): readonly ProjectedNode[] {
  return project(JSON.parse(readFileSync(path.join(import.meta.dirname, '../fixtures/snapshots', platform, `${scenario}.json`), 'utf8')) as RawSnapshot);
}

const rect = { x: 0, y: 100, width: 200, height: 40 };

const ANDROID_FORM = form([
  { depth: 0, role: 'android.widget.FrameLayout', hittable: false, rect: { x: 0, y: 0, width: 400, height: 800 } },
  { depth: 1, role: 'android.widget.EditText', identifier: 'email', hittable: false, rect },
  { depth: 1, role: 'android.widget.EditText', identifier: 'locked', enabled: false, hittable: false, rect },
  { depth: 1, role: 'android.widget.Button', identifier: 'Submit', label: 'Submit', hittable: true, rect },
  { depth: 1, role: 'android.view.View', identifier: 'spacer', rect: { x: 0, y: 0, width: 0, height: 0 } },
]);

describe.each(engines)('selectors matched by %s', (_name, engine) => {
  const ids = (platform: MobilePlatform, selector: string, index = captured(platform, 'text-input-variations')): (string | undefined)[] =>
    compileSelector(selector, platform, engine)(index).map((entry) => entry.raw.identifier);

  describe('term rules', () => {
    it('reads editable as a fillable type that is enabled', () => {
      expect(ids('android', 'editable', ANDROID_FORM)).toEqual(['email']);
      expect(ids('android', 'editable=false', ANDROID_FORM)).not.toContain('email');
    });

    it('compares text case-insensitively', () => {
      expect(ids('android', 'id=EMAIL', ANDROID_FORM)).toEqual(['email']);
      expect(ids('android', 'label=submit', ANDROID_FORM)).toEqual(['Submit']);
    });

    it('reads visible as hittable or a non-empty frame', () => {
      expect(ids('android', 'hidden', ANDROID_FORM)).toEqual(['spacer']);
      expect(ids('android', 'visible', ANDROID_FORM)).toEqual([undefined, 'email', 'locked', 'Submit']);
    });

    it('matches hittable only on a node that reports it', () => {
      expect(ids('android', 'hittable', ANDROID_FORM)).toEqual(['Submit']);
    });

    it('matches every term of an alternative, and enabled by the node flag', () => {
      expect(ids('android', 'enabled=false', ANDROID_FORM)).toEqual(['locked']);
      expect(ids('android', 'role=text-field enabled=true', ANDROID_FORM)).toEqual(['email']);
    });
  });

  describe('captured device snapshots', () => {
    for (const platform of ['ios', 'android'] as const) {
      describe(platform, () => {
        it('matches editable by fillable types', () => {
          expect(ids(platform, 'editable')).toEqual(['username-input', 'pin-input', 'notes-input']);
        });

        it('matches text by the first non-empty label, value, or identifier', () => {
          expect(ids(platform, 'text=username-input')).toEqual(['username-input']);
        });

        it('matches role by the node kind, not the getByRole role', () => {
          expect(ids(platform, 'role=text-field')).toEqual(platform === 'ios' ? ['username-input', 'pin-input'] : ['username-input', 'pin-input', 'notes-input']);
          expect(ids(platform, 'role=textbox')).toEqual([]);
        });

        it('returns every match of the first alternative that matches, in snapshot order', () => {
          expect(ids(platform, 'id=missing || editable || role=button')).toEqual(['username-input', 'pin-input', 'notes-input']);
          expect(ids(platform, 'id=missing')).toEqual([]);
        });
      });
    }

    it('rejects a ref, which is not a selector', () => {
      expect(() => compileSelector('@e3', 'ios', engine)).toThrowError(expect.objectContaining({ code: 'ENGINE_FAILURE' }));
    });
  });
});
