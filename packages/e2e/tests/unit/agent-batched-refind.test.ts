/**
 * A turn that batches actions addresses the screen the model saw, while each
 * action's own look re-observes. An id the newest screen no longer lists is
 * re-found by its descriptor, but only by what told the node apart on the
 * screen that listed it: the one twin left may be another row's button.
 */

import { describe, expect, it } from 'vitest';
import { defineEngine, LOCATOR_ACTION_KINDS, type SemanticNode } from '@e2e-dev/core/lib/engine/index';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { runAgentStepsOnFakeTime } from '../helpers/agent-fake-time.ts';
import { startWith } from '../helpers/fake-engine.ts';
import { installFakeLoopModel, loopCalls } from '../helpers/fake-loop-model.ts';
import { snapshot } from '../helpers/snapshot.ts';

runAgentStepsOnFakeTime();

/**
 * A list of Alpha and Beta, each row with a Done and a Delete button that
 * both remove it. A node keeps its id for as long as it exists, or gets a new
 * one on every look, as a device mints them and a page that redraws its list.
 * Test ids name the row; a row may lead with its name or its number as
 * text, which keys the row (`containerKey`).
 */
function listEngine(options: { readonly renumbers: boolean; readonly testIds?: boolean; readonly rowKey?: 'name' | 'number' }) {
  const rows = ['Alpha', 'Beta'];
  const tapped: string[] = [];
  const keys = new Map<string, string>();
  const ids = new Map<string, string>();
  let counter = 0;
  const idOf = (key: string): string => {
    const kept = options.renumbers ? undefined : ids.get(key);
    if (kept !== undefined) return kept;
    const id = `n${String((counter += 1))}`;
    ids.set(key, id);
    keys.set(id, key);
    return id;
  };
  const button = (row: string, name: string): SemanticNode => ({
    ref: { id: idOf(`${row} ${name}`), revision: '' },
    role: 'button',
    name,
    ...(options.testIds === true ? { testId: `${name.toLowerCase()}-${row.toLowerCase()}` } : {}),
  });
  const label = (row: string): SemanticNode => ({
    ref: { id: idOf(`${row} label`), revision: '' },
    role: 'text',
    text: options.rowKey === 'name' ? row : String(rows.indexOf(row) + 1),
  });
  const engine = defineEngine({
    name: 'fake',
    version: '1',
    platform: 'custom',
    start: startWith({
      observe: async () =>
        snapshot(
          rows.map((row) => ({
            ref: { id: idOf(row), revision: '' },
            role: 'listitem',
            name: row,
            children: [...(options.rowKey === undefined ? [] : [label(row)]), button(row, 'Done'), button(row, 'Delete')],
          })),
        ),
      actions: { kinds: LOCATOR_ACTION_KINDS },
      perform: async (ref) => {
        const key = keys.get(ref.id)!;
        tapped.push(key);
        rows.splice(rows.indexOf(key.split(' ')[0]!), 1);
      },
    }),
  });
  return { engine, tapped, rows };
}

/** The id the listing gives `name`'s button in `row`. */
function buttonId(listing: string, row: string, name: string): string {
  const lines = listing.split('\n');
  const start = lines.findIndex((line) => line.includes(`listitem "${row}"`));
  const line = lines.slice(start).find((candidate) => candidate.includes(`button "${name}"`));
  return /#(\S+)/.exec(line ?? '')![1]!;
}

/** One `agent.act` whose first reply taps the two buttons, then completes; a later turn completes. */
async function tapBoth(fake: ReturnType<typeof listEngine>, first: readonly [string, string], second: readonly [string, string]): Promise<void> {
  const model = installFakeLoopModel((call) => {
    if (call.turn > 1) return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'done' } }];
    return [
      { toolName: 'tap', input: { target: buttonId(call.prompt, ...first) } },
      { toolName: 'tap', input: { target: buttonId(call.prompt, ...second) } },
      { toolName: 'complete_step', input: { status: 'passed', summary: 'done' } },
    ];
  });
  const { fixtures } = await attemptFixtures(fake.engine, { config: { agents: { default: { model } } } });
  await fixtures.agent.act('tap the two buttons');
}

describe('a batched tap whose node the previous tap removed', () => {
  it.each([
    { label: 'kept ids, by role and name', renumbers: false },
    { label: 'kept ids, by test id', renumbers: false, testIds: true },
    { label: 'new ids, by role and name', renumbers: true },
    { label: 'new ids, by test id', renumbers: true, testIds: true },
    { label: 'new ids, by role and name in rows keyed by name', renumbers: true, rowKey: 'name' },
    { label: 'new ids, by role and name in rows keyed by number', renumbers: true, rowKey: 'number' },
  ] as const)('fails rather than tap the button of the same name in the next row, $label', async (options) => {
    const fake = listEngine(options);
    await tapBoth(fake, ['Alpha', 'Done'], ['Alpha', 'Delete']);
    expect(fake.tapped).toEqual(['Alpha Done']);
    expect(fake.rows).toEqual(['Beta']);
    expect(loopCalls[1]!.toolResults[1]).toMatch(/^tap #?n\d+ failed: LOCATOR_NOT_FOUND: /);
  });

  it('fails rather than tap the next row once the previous tap moved the text that keys the row', async () => {
    const rows = ['Alpha', 'Beta', 'Gamma'];
    let preferred = 'Alpha';
    const tapped: string[] = [];
    const names = new Map<string, string>();
    let counter = 0;
    const ref = (name: string): SemanticNode['ref'] => {
      const id = `n${String((counter += 1))}`;
      names.set(id, name);
      return { id, revision: '' };
    };
    const engine = defineEngine({
      name: 'fake',
      version: '1',
      platform: 'custom',
      start: startWith({
        observe: async () =>
          snapshot(
            rows.map((row) => ({
              ref: ref(row),
              role: 'listitem',
              name: row,
              children: [
                ...(row === preferred ? [{ ref: ref(`${row} badge`), role: 'text', text: 'Default' }] : []),
                { ref: ref(`${row} label`), role: 'text', text: row },
                ...(row === preferred ? [] : [{ ref: ref(`${row} Set default`), role: 'button', name: 'Set default' }]),
                { ref: ref(`${row} Delete`), role: 'button', name: 'Delete' },
              ],
            })),
          ),
        actions: { kinds: LOCATOR_ACTION_KINDS },
        perform: async (target) => {
          const name = names.get(target.id)!;
          tapped.push(name);
          if (name.endsWith(' Set default')) preferred = name.split(' ')[0]!;
        },
      }),
    });
    await tapBoth({ engine, tapped, rows }, ['Beta', 'Set default'], ['Alpha', 'Delete']);
    expect(tapped).toEqual(['Beta Set default']);
    expect(loopCalls[1]!.toolResults[1]).toMatch(/^tap #?n\d+ failed: LOCATOR_NOT_FOUND: /);
  });

  it('still re-finds a renumbered node its test id told apart', async () => {
    const fake = listEngine({ renumbers: true, testIds: true });
    await tapBoth(fake, ['Beta', 'Done'], ['Alpha', 'Delete']);
    expect(fake.tapped).toEqual(['Beta Done', 'Alpha Delete']);
    expect(loopCalls).toHaveLength(1);
  });

  it('still re-finds a renumbered node its row told apart', async () => {
    const fake = listEngine({ renumbers: true, rowKey: 'name' });
    await tapBoth(fake, ['Alpha', 'Done'], ['Beta', 'Done']);
    expect(fake.tapped).toEqual(['Alpha Done', 'Beta Done']);
    expect(loopCalls).toHaveLength(1);
  });

  it('still re-finds a renumbered control nothing else read like once the previous tap renamed its row', async () => {
    let status = 'Loading';
    const tapped: string[] = [];
    const names = new Map<string, string>();
    let counter = 0;
    const node = (name: string): SemanticNode['ref'] => {
      const id = `n${String((counter += 1))}`;
      names.set(id, name);
      return { id, revision: '' };
    };
    const engine = defineEngine({
      name: 'fake',
      version: '1',
      platform: 'custom',
      start: startWith({
        observe: async () =>
          snapshot([
            {
              ref: node('row'),
              role: 'listitem',
              name: status,
              children: [
                { ref: node('status'), role: 'text', text: status },
                { ref: node('Load'), role: 'button', name: 'Load' },
                { ref: node('Save'), role: 'button', name: 'Save' },
              ],
            },
          ]),
        actions: { kinds: LOCATOR_ACTION_KINDS },
        perform: async (ref) => {
          const name = names.get(ref.id)!;
          tapped.push(name);
          if (name === 'Load') status = 'Ready';
        },
      }),
    });
    await tapBoth({ engine, tapped, rows: [] }, ['Loading', 'Load'], ['Loading', 'Save']);
    expect(tapped).toEqual(['Load', 'Save']);
    expect(loopCalls).toHaveLength(1);
  });
});
