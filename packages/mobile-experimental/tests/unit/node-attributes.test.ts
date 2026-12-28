import { describe, expect, it } from 'vitest';
import type { SemanticNode } from '@e2e-dev/core/engine';
import { projectSnapshot } from '../../src/nodes.ts';
import { rawNodes, type NodeFixture } from '../helpers/screens.ts';

function attributesOfNode(node: NodeFixture): SemanticNode['attributes'] {
  return projectSnapshot(rawNodes([node]), { mintId: () => 'n1', viewport: { width: 400, height: 800 } }).roots[0]?.attributes;
}

describe('device node attributes', () => {
  const field = { label: 'Name field', identifier: 'name-input', placeholder: 'Type your name', editable: true };

  it('reads label, resource-id, class, and placeholder on iOS', () => {
    expect(attributesOfNode({ ...field, role: 'TextField', value: 'Ada Lovelace' })).toEqual({
      label: 'Name field',
      'resource-id': 'name-input',
      class: 'TextField',
      placeholder: 'Type your name',
    });
  });

  it('reads the content description as label and content-desc on Android', () => {
    expect(attributesOfNode({ ...field, role: 'android.widget.EditText', label: 'Ada Lovelace', contentDescription: 'Name field' })).toEqual({
      label: 'Name field',
      'resource-id': 'name-input',
      class: 'android.widget.EditText',
      'content-desc': 'Name field',
      placeholder: 'Type your name',
    });
  });

  it('reads a text as the label on Android, and never a placeholder or an empty name', () => {
    expect(attributesOfNode({ role: 'android.widget.TextView', label: 'Log in' })).toEqual({ label: 'Log in', class: 'android.widget.TextView' });
    expect(attributesOfNode({ role: 'android.widget.EditText', label: 'Type your name', hintShowing: true })).toEqual({ class: 'android.widget.EditText' });
    expect(attributesOfNode({ role: 'android.widget.EditText', label: '', contentDescription: 'Email address', hintShowing: true })).toMatchObject({ label: 'Email address', 'content-desc': 'Email address' });
  });

  it('leaves out what the platform did not report', () => {
    expect(attributesOfNode({ role: 'Other' })).toEqual({ class: 'Other' });
    expect(attributesOfNode({ role: '' })).toBeUndefined();
  });

  it('reads content-desc only on Android', () => {
    expect(attributesOfNode({ role: 'android.view.View', contentDescription: 'Close' })).toEqual({ label: 'Close', class: 'android.view.View', 'content-desc': 'Close' });
    expect(attributesOfNode({ role: 'Button', label: 'Done', contentDescription: 'Close' })).toEqual({ label: 'Done', class: 'Button' });
  });
});
