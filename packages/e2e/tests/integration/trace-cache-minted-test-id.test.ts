import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withAcceleratedClock } from '../helpers/accelerated-clock.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { nodeIdFor } from '../helpers/fake-loop-model.ts';
import { createProject, resultByTitle, runExisting, type FixtureProject } from '../helpers/run-project.ts';
import { readEntries } from '../helpers/trace-cache.ts';
import type { StepExecutor, StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';
import type { ActionTrace, TraceTargetDescriptor } from '@e2e-dev/core/lib/cache/trace';

const GRAPH_SUITE = `import { test, expect } from 'e2e';

test('adds a node', async ({ agent, screen }) => {
  await screen.navigate('/graph');
  await agent.act('add a node');
  await expect(screen.getByRole('status')).toHaveText('Node added');
});

test('selects the node', async ({ agent, screen }) => {
  await screen.navigate('/graph?seeded');
  await agent.act('select the node');
  await expect(screen.getByRole('status')).toHaveText('Node selected');
});
`;

function graphExecutor(record: { calls: number }): StepExecutor {
  return {
    name: 'graph-executor',
    version: 'test',
    async runStep(context: StepExecutorContext) {
      record.calls += 1;
      const observation = await context.observe();
      if ((context.replayedPrefix?.replayedActions.length ?? 0) === 0) {
        const target = context.step.instruction === 'add a node' ? /button "Add node"/ : /box testid="rf__node-/;
        await context.actions.tap({ id: nodeIdFor(observation.text, target) });
      }
      return { status: 'passed' as const, summary: 'tapped', verify: [{ role: 'status', name: context.step.instruction === 'add a node' ? 'Node added' : 'Node selected', check: 'visible' }] };
    },
  };
}

function firstTapTarget(payload: ActionTrace): TraceTargetDescriptor | undefined {
  const [first] = payload.actions;
  return first?.name === 'tap' ? first.target : undefined;
}

describe('trace cache: a node whose test id is minted per load', () => {
  let app: FixtureApp;
  let project: FixtureProject;
  const records: { calls: number }[] = [];

  const options = () => {
    const record = { calls: 0 };
    records.push(record);
    return {
      appUrl: app.url,
      config: {
        tests: 'tests/**/*.e2e.ts',
        reporters: ['json'] as const,
        agents: { default: { executor: graphExecutor(record) } },
        cache: 'read-write' as const,
      },
    };
  };

  beforeAll(async () => {
    app = await startFixtureApp();
    project = createProject({ 'tests/graph.e2e.ts': GRAPH_SUITE });
  }, 60_000);

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it('hands the click back with nothing pressed once the id changed, and still replays the step beside it', async () => {
    const first = await runExisting(project, options());
    expect(first.exitCode).toBe(0);
    const targets = (await readEntries(project)).map(({ entry }) => firstTapTarget(entry.payload));
    expect(targets.find((target) => target?.name !== 'Add node')).toEqual({ role: 'box', testId: expect.stringMatching(/^rf__node-/u) });

    const second = await withAcceleratedClock(() => runExisting(project, options()));
    expect(second.exitCode).toBe(0);
    expect(records.at(-1)!.calls).toBe(1);
    const cacheOf = (title: string) => resultByTitle(second, title).attempts.at(-1)!.steps.find((s) => s.api === 'agent.act')!.cache;
    expect(cacheOf('adds a node')).toMatchObject({ mode: 'self-finalized', replayedActions: 1, totalActions: 1 });
    expect(cacheOf('selects the node')).toMatchObject({ mode: 'missed', reason: 'target-not-found', replayedActions: 0 });
  }, 240_000);
});
