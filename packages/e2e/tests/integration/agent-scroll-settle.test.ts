/** Scrolling to text settles each page once, including on a zero-turn replay. */

import { describe, expect, it } from 'vitest';
import type { StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import type { EngineErrorCode, ViewportIntersection } from '@e2e-dev/core/lib/engine/index';
import { engineFailure } from '../helpers/engine-runtime.ts';
import { createFakeEngine, FAKE_APP, FAKE_APP_URL } from '../helpers/fake-engine.ts';
import { nodeIdFor } from '../helpers/fake-loop-model.ts';
import { createProject, resultByTitle, runExisting } from '../helpers/run-project.ts';
import type { ScriptedNode } from '../helpers/scripted-scene.ts';

const SUITE = `import { test, expect } from 'e2e';
test('reaches and taps the row', async ({ app, agent, screen }) => {
  await app.open();
  await agent.act('reach and tap the final row');
  await expect(screen.getByRole('status', { name: 'Result' })).toHaveText('tapped');
});`;

describe('the look after scrolling to text', () => {
  it.each([0, 2])('keeps the stability check without another change wait after %i pages', async (pages) => {
    let observations = 0;
    let afterScroll = 0;
    let executorCalls = 0;
    let observationsAtLastSwipe = 0;
    const beforeTap: number[] = [];
    const fake = createFakeEngine({
      platform: 'ios',
      actions: ['tap', 'swipe'],
      observe: () => { observations += 1; },
      perform: (_ref, action) => {
        if (action.kind === 'swipe') observationsAtLastSwipe = observations;
        if (action.kind === 'tap') beforeTap.push(observations - observationsAtLastSwipe);
      },
      scene: () => {
        const result: ScriptedNode = { id: 'result', role: 'status', name: 'Result', text: 'waiting' };
        return [result, {
          id: 'row', role: 'button', name: 'Final row', appearsAfterSwipes: pages,
          rect: { x: 0, y: 20, width: 100, height: 40 },
          on: (action) => { if (action.kind === 'tap') result.text = 'tapped'; },
        }];
      },
    });
    const executor: StepExecutor = {
      name: 'scroll-settle', version: '1',
      async runStep(context) {
        executorCalls += 1;
        await context.observe();
        await context.actions.scrollUntil('Final row', 'down');
        const started = observations;
        const screen = await context.observe();
        afterScroll = observations - started;
        await context.actions.tap({ id: nodeIdFor(screen.text, /button "Final row"/u) });
        return { status: 'passed', summary: 'tapped the final row' };
      },
    };
    const project = createProject({ 'tests/scroll.e2e.ts': SUITE });
    const options = {
      appUrl: FAKE_APP_URL,
      config: { tests: 'tests/**/*.e2e.ts', targets: [{ name: 'device', engine: fake.engine, app: FAKE_APP }], agents: { default: { executor } }, cache: 'read-write' as const },
    };
    try {
      const recorded = await runExisting(project, options);
      const replayed = await runExisting(project, options);
      expect(recorded.exitCode, JSON.stringify(recorded.report.run.errors)).toBe(0);
      expect(replayed.exitCode).toBe(0);
      expect(executorCalls).toBe(1);
      const replay = resultByTitle(replayed, 'reaches and taps the row').attempts[0]!.steps.find((step) => step.api === 'agent.act');
      expect(replay?.cache).toMatchObject({ mode: 'self-finalized', replayedActions: 2 });
      expect(afterScroll).toBe(2);
      if (pages > 0) expect(beforeTap).toEqual([4, 4]);
    } finally {
      project.cleanup();
    }
  });

  it('still waits for the final scrollIntoView operation to change the screen', async () => {
    let afterScroll: string | undefined;
    const fake = createFakeEngine({
      platform: 'web',
      actions: ['tap', 'swipe', 'scrollIntoView'],
      scene: (stage) => {
        const result: ScriptedNode = { id: 'result', role: 'status', name: 'Result', text: 'waiting' };
        return [result, {
          id: 'row', role: 'button', name: 'Final row',
          rect: { x: 0, y: 900, width: 100, height: 40 },
          on: (action) => {
            if (action.kind === 'scrollIntoView') stage.after(250, () => { result.text = 'in view'; });
            if (action.kind === 'tap') result.text = 'tapped';
          },
        }];
      },
    });
    const executor: StepExecutor = {
      name: 'scroll-into-view',
      async runStep(context) {
        await context.observe();
        await context.actions.scrollUntil('Final row', 'down');
        const screen = await context.observe();
        afterScroll = screen.text;
        await context.actions.tap({ id: nodeIdFor(screen.text, /button "Final row"/u) });
        return { status: 'passed', summary: 'tapped the final row' };
      },
    };
    const project = createProject({ 'tests/scroll.e2e.ts': SUITE });
    try {
      const outcome = await runExisting(project, {
        appUrl: FAKE_APP_URL,
        config: { tests: 'tests/**/*.e2e.ts', targets: [{ name: 'surface', engine: fake.engine, app: FAKE_APP }], agents: { default: { executor } } },
      });
      expect(outcome.exitCode, JSON.stringify(outcome.report.run.errors)).toBe(0);
      expect(afterScroll).toContain('in view');
    } finally {
      project.cleanup();
    }
  });

  it.each([
    ['partially inside the viewport', { x: 0, y: 700, width: 100, height: 40 }],
    ['missing a rect', undefined],
  ] satisfies readonly (readonly [string, ScriptedNode['rect']])[])(
    'still waits for the final scrollIntoView operation to change the screen when the row is %s',
    async (_case, rect) => {
      let afterScroll: string | undefined;
      const fake = createFakeEngine({
        platform: 'web',
        actions: ['tap', 'swipe', 'scrollIntoView'],
        measureViewportIntersection: () => ({ intersects: true, ratio: 1 }),
        scene: (stage) => {
          const result: ScriptedNode = { id: 'result', role: 'status', name: 'Result', text: 'waiting' };
          return [result, {
            id: 'row', role: 'button', name: 'Final row',
            ...(rect === undefined ? {} : { rect }),
            on: (action) => {
              if (action.kind === 'scrollIntoView') stage.after(250, () => { result.text = 'in view'; });
              if (action.kind === 'tap') result.text = 'tapped';
            },
          }];
        },
      });
      const executor: StepExecutor = {
        name: 'scroll-into-view',
        async runStep(context) {
          await context.observe();
          await context.actions.scrollUntil('Final row', 'down');
          const screen = await context.observe();
          afterScroll = screen.text;
          await context.actions.tap({ id: nodeIdFor(screen.text, /button "Final row"/u) });
          return { status: 'passed', summary: 'tapped the final row' };
        },
      };
      const project = createProject({ 'tests/scroll.e2e.ts': SUITE });
      try {
        const outcome = await runExisting(project, {
          appUrl: FAKE_APP_URL,
          config: { tests: 'tests/**/*.e2e.ts', targets: [{ name: 'surface', engine: fake.engine, app: FAKE_APP }], agents: { default: { executor } } },
        });
        expect(outcome.exitCode, JSON.stringify(outcome.report.run.errors)).toBe(0);
        expect(afterScroll).toContain('in view');
      } finally {
        project.cleanup();
      }
    },
  );

  it.each([
    ['the engine cannot measure viewport intersection', undefined],
    ['a nested overflow container clips the row partially', { intersects: true, ratio: 0.5 }],
    ['a nested overflow container clips the row completely', { intersects: false, ratio: 0 }],
    ['the engine reports intersection without a full ratio', { intersects: true }],
  ] satisfies readonly (readonly [string, ViewportIntersection | undefined])[])(
    'still waits for the final scrollIntoView operation when the top-level rect fits but %s',
    async (_case, intersection) => {
      let afterScroll: string | undefined;
      const fake = createFakeEngine({
        platform: 'web',
        actions: ['tap', 'swipe', 'scrollIntoView'],
        ...(intersection === undefined ? {} : { measureViewportIntersection: () => intersection }),
        scene: (stage) => {
          const result: ScriptedNode = { id: 'result', role: 'status', name: 'Result', text: 'waiting' };
          return [result, {
            id: 'row', role: 'button', name: 'Final row',
            rect: { x: 0, y: 20, width: 100, height: 40 },
            on: (action) => {
              if (action.kind === 'scrollIntoView') stage.after(250, () => { result.text = 'in view'; });
              if (action.kind === 'tap') result.text = 'tapped';
            },
          }];
        },
      });
      const executor: StepExecutor = {
        name: 'scroll-into-view',
        async runStep(context) {
          await context.observe();
          await context.actions.scrollUntil('Final row', 'down');
          const screen = await context.observe();
          afterScroll = screen.text;
          await context.actions.tap({ id: nodeIdFor(screen.text, /button "Final row"/u) });
          return { status: 'passed', summary: 'tapped the final row' };
        },
      };
      const project = createProject({ 'tests/scroll.e2e.ts': SUITE });
      try {
        const outcome = await runExisting(project, {
          appUrl: FAKE_APP_URL,
          config: { tests: 'tests/**/*.e2e.ts', targets: [{ name: 'surface', engine: fake.engine, app: FAKE_APP }], agents: { default: { executor } } },
        });
        expect(outcome.exitCode, JSON.stringify(outcome.report.run.errors)).toBe(0);
        expect(afterScroll).toContain('in view');
      } finally {
        project.cleanup();
      }
    },
  );

  it('skips scrollIntoView and the change wait while keeping the stability check when the engine confirms the row is already fully visible', async () => {
    let observations = 0;
    let scrollIntoViewCalls = 0;
    let afterScroll = 0;
    let afterScrollMs = 0;
    const fake = createFakeEngine({
      platform: 'web',
      actions: ['tap', 'swipe', 'scrollIntoView'],
      measureViewportIntersection: () => ({ intersects: true, ratio: 1 }),
      observe: () => { observations += 1; },
      perform: (_ref, action) => {
        if (action.kind === 'scrollIntoView') scrollIntoViewCalls += 1;
      },
      scene: (stage) => {
        const result: ScriptedNode = { id: 'result', role: 'status', name: 'Result', text: 'waiting' };
        return [result, {
          id: 'row', role: 'button', name: 'Final row', appearsAfterSwipes: 1,
          rect: { x: 0, y: 20, width: 100, height: 40 },
          on: (action) => {
            // Simulates an engine whose scrollIntoView fallback centers the row and triggers a delayed update.
            if (action.kind === 'scrollIntoView') stage.after(250, () => { result.text = 'centered'; });
            if (action.kind === 'tap') result.text = 'tapped';
          },
        }];
      },
    });
    const executor: StepExecutor = {
      name: 'scroll-already-in-view',
      async runStep(context) {
        await context.observe();
        await context.actions.scrollUntil('Final row', 'down');
        const started = observations;
        const startedMs = Date.now();
        const screen = await context.observe();
        afterScroll = observations - started;
        afterScrollMs = Date.now() - startedMs;
        await context.actions.tap({ id: nodeIdFor(screen.text, /button "Final row"/u) });
        return { status: 'passed', summary: 'tapped the final row' };
      },
    };
    const project = createProject({ 'tests/scroll.e2e.ts': SUITE });
    try {
      const outcome = await runExisting(project, {
        appUrl: FAKE_APP_URL,
        config: { tests: 'tests/**/*.e2e.ts', targets: [{ name: 'surface', engine: fake.engine, app: FAKE_APP }], agents: { default: { executor } } },
      });
      expect(outcome.exitCode, JSON.stringify(outcome.report.run.errors)).toBe(0);
      expect(scrollIntoViewCalls).toBe(0);
      expect(afterScroll).toBe(2);
      expect(afterScrollMs).toBeLessThan(400);
    } finally {
      project.cleanup();
    }
  });

  it.each([
    ['OPERATION_TIMEOUT', false],
    ['FRAME_NOT_FOUND', true],
    ['FRAME_AMBIGUOUS', false],
    ['NOT_ACTIONABLE', false],
    ['NODE_STALE', true],
    ['UNSUPPORTED_CAPABILITY', false],
  ] satisfies readonly (readonly [EngineErrorCode, boolean])[])(
    'falls back to scrollIntoView and keeps the change wait when viewportIntersection fails recoverably with %s',
    async (code, retryable) => {
      let scrollIntoViewCalls = 0;
      let afterScroll: string | undefined;
      const fake = createFakeEngine({
        platform: 'web',
        actions: ['tap', 'swipe', 'scrollIntoView'],
        measureViewportIntersection: () => {
          throw engineFailure(code, `measurement failed (${code})`, retryable);
        },
        perform: (_ref, action) => {
          if (action.kind === 'scrollIntoView') scrollIntoViewCalls += 1;
        },
        scene: (stage) => {
          const result: ScriptedNode = { id: 'result', role: 'status', name: 'Result', text: 'waiting' };
          return [result, {
            id: 'row', role: 'button', name: 'Final row',
            rect: { x: 0, y: 20, width: 100, height: 40 },
            on: (action) => {
              if (action.kind === 'scrollIntoView') stage.after(250, () => { result.text = 'in view'; });
              if (action.kind === 'tap') result.text = 'tapped';
            },
          }];
        },
      });
      const executor: StepExecutor = {
        name: 'scroll-probe-fallback',
        async runStep(context) {
          await context.observe();
          await context.actions.scrollUntil('Final row', 'down');
          const screen = await context.observe();
          afterScroll = screen.text;
          await context.actions.tap({ id: nodeIdFor(screen.text, /button "Final row"/u) });
          return { status: 'passed', summary: 'tapped the final row' };
        },
      };
      const project = createProject({ 'tests/scroll.e2e.ts': SUITE });
      try {
        const outcome = await runExisting(project, {
          appUrl: FAKE_APP_URL,
          config: { tests: 'tests/**/*.e2e.ts', targets: [{ name: 'surface', engine: fake.engine, app: FAKE_APP }], agents: { default: { executor } } },
        });
        expect(outcome.exitCode, JSON.stringify(outcome.report.run.errors)).toBe(0);
        expect(scrollIntoViewCalls).toBe(1);
        expect(afterScroll).toContain('in view');
      } finally {
        project.cleanup();
      }
    },
  );

  it.each(['CANCELLED', 'ENGINE_FAILURE', 'INVALID_STATE', 'APP_UNREACHABLE'] satisfies readonly EngineErrorCode[])(
    'propagates %s from viewportIntersection without attempting scrollIntoView',
    async (code) => {
      let scrollIntoViewCalls = 0;
      let caught: unknown;
      const fake = createFakeEngine({
        platform: 'web',
        actions: ['tap', 'swipe', 'scrollIntoView'],
        measureViewportIntersection: () => {
          throw engineFailure(code, `terminal failure (${code})`);
        },
        perform: (_ref, action) => {
          if (action.kind === 'scrollIntoView') scrollIntoViewCalls += 1;
        },
        scene: () => [
          { id: 'result', role: 'status', name: 'Result', text: 'waiting' },
          { id: 'row', role: 'button', name: 'Final row', rect: { x: 0, y: 20, width: 100, height: 40 } },
        ],
      });
      const executor: StepExecutor = {
        name: 'scroll-probe-terminal',
        async runStep(context) {
          await context.observe();
          try {
            await context.actions.scrollUntil('Final row', 'down');
          } catch (cause) {
            caught = cause;
            throw cause;
          }
          return { status: 'passed', summary: 'unreachable' };
        },
      };
      const project = createProject({ 'tests/scroll.e2e.ts': SUITE });
      try {
        const outcome = await runExisting(project, {
          appUrl: FAKE_APP_URL,
          config: { tests: 'tests/**/*.e2e.ts', targets: [{ name: 'surface', engine: fake.engine, app: FAKE_APP }], agents: { default: { executor } } },
        });
        expect(outcome.exitCode).not.toBe(0);
        expect(scrollIntoViewCalls).toBe(0);
        expect(caught).toBeDefined();
      } finally {
        project.cleanup();
      }
    },
  );
});
