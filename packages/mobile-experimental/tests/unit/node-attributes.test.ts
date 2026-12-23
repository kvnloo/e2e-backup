import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SemanticNode } from '@e2e-dev/core/engine';
import { projectSnapshot } from '../../src/nodes.ts';
import type { RawSnapshot } from '../../src/wire.ts';
import { rawNodes, type NodeFixture } from '../helpers/screens.ts';

const ROOT = path.join(import.meta.dirname, '../fixtures/snapshots');

function attributesOf(platform: 'ios' | 'android', scenario: string, testId: string): SemanticNode['attributes'] {
  const raw = JSON.parse(readFileSync(path.join(ROOT, platform, `${scenario}.json`), 'utf8')) as RawSnapshot;
  let counter = 0;
  const projected = projectSnapshot(raw.nodes, { mintId: () => `n${(counter += 1)}`, viewport: raw.viewport });
  const node = projected.index.map((entry) => entry.node).find((candidate) => candidate.testId === testId);
  if (node === undefined) throw new Error(`no node #${testId} in ${platform}/${scenario}`);
  return node.attributes;
}

function attributesOfNode(node: NodeFixture): SemanticNode['attributes'] {
  return projectSnapshot(rawNodes([node]), { mintId: () => 'n1', viewport: { width: 400, height: 800 } }).roots[0]?.attributes;
}

describe('device node attributes', () => {
  it('reads label, resource-id, class, and placeholder on iOS', () => {
    expect(attributesOf('ios', 'control-inventory', 'name-input')).toEqual({
      label: 'Name field',
      'resource-id': 'name-input',
      class: 'TextField',
      placeholder: 'Type your name',
    });
    expect(attributesOf('ios', 'control-inventory', 'BackButton')).toEqual({
      label: 'Benchmark Examples',
      'resource-id': 'BackButton',
      class: 'Button',
    });
  });

  it('reads the content description as label and content-desc on Android', () => {
    expect(attributesOf('android', 'control-inventory', 'name-input')).toEqual({
      label: 'Name field',
      'resource-id': 'name-input',
      class: 'android.widget.EditText',
      'content-desc': 'Name field',
      placeholder: 'Type your name',
    });
    expect(attributesOf('android', 'control-inventory', 'inventory-header')).toEqual({
      label: 'Inventory heading',
      'resource-id': 'inventory-header',
      class: 'android.view.View',
      'content-desc': 'Inventory heading',
    });
  });

  it('reads a text as the label on Android, and never a placeholder or an empty name', () => {
    expect(attributesOfNode({ role: 'android.widget.TextView', label: 'Log in' })).toEqual({ label: 'Log in', class: 'android.widget.TextView' });
    expect(attributesOfNode({ role: 'android.widget.EditText', label: 'Type your name', hintShowing: true })).toEqual({ class: 'android.widget.EditText' });
    expect(attributesOfNode({ role: 'android.widget.EditText', label: '', contentDescription: 'Email address', hintShowing: true })).toMatchObject({ label: 'Email address', 'content-desc': 'Email address' });
  });

  it('drops the XCUIElementType prefix and leaves out what the platform did not report', () => {
    expect(attributesOfNode({ role: 'Other' })).toEqual({ class: 'Other' });
    expect(attributesOfNode({ role: 'XCUIElementTypeTextField' })).toEqual({ class: 'TextField' });
    expect(attributesOfNode({ role: '' })).toBeUndefined();
  });

  it('reads content-desc only on Android', () => {
    expect(attributesOfNode({ role: 'android.view.View', contentDescription: 'Close' })).toEqual({ label: 'Close', class: 'android.view.View', 'content-desc': 'Close' });
    expect(attributesOfNode({ role: 'Button', label: 'Done', contentDescription: 'Close' })).toEqual({ label: 'Done', class: 'Button' });
  });
});
