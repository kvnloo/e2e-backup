import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defineEngine } from '@e2e-dev/core/lib/engine/index';
import { judgment } from '../helpers/fake-model.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { createProject, resultByTitle, runExisting } from '../helpers/run-project.ts';
import { createScriptedInstance, scriptedResult } from '../helpers/scripted-model.ts';
import { snapshot } from '../helpers/snapshot.ts';
import { startWith } from '../helpers/fake-engine.ts';

function fakeEngine() {
  return defineEngine({
    platform: 'custom',
    name: 'fake',
    version: '1',
    appIdentity: () => 'fake',
    start: startWith({ observe: async () => snapshot([]) }),
  });
}

describe('reported model usage', () => {
  it('keeps run totals representable when separate steps overflow their sum', async () => {
    const project = createProject({ 'tests/usage.e2e.ts': `import { test } from 'e2e';
      test('judge twice', async ({ agent }) => {
        await agent.assert('ready');
        await agent.assert('still ready');
      });` });
    const model = createScriptedInstance('test', 'usage', async () => ({
      ...scriptedResult([{ type: 'text', text: JSON.stringify(judgment(true, 'ready')) }], 'stop'),
      usage: { inputTokens: { total: Number.MAX_SAFE_INTEGER }, outputTokens: { total: 0 } },
      providerMetadata: { gateway: { cost: String(Number.MAX_VALUE) } },
    }));
    try {
      const outcome = await runExisting(project, { appUrl: 'http://127.0.0.1:4599', config: {
        targets: [{ name: 'fake', engine: fakeEngine() }], agents: { default: { model } }, cache: 'off',
      } });
      expect(outcome.status).toBe('passed');
      assertValidReport(outcome.report);
      assertValidReport(JSON.parse(readFileSync(path.join(project.dir, '.e2e/report.json'), 'utf8')));
      expect(outcome.report.run.usage.modelTokens).toBe(Number.MAX_SAFE_INTEGER);
      expect(outcome.report.run.usage).not.toHaveProperty('estimatedCostUsd');
      expect(outcome.results[0]!.attempts[0]!.steps.map((step) => step.model?.estimatedCostUsd))
        .toEqual([Number.MAX_VALUE, Number.MAX_VALUE]);
    } finally {
      project.cleanup();
    }
  });

  it.each([-1, 0.5, NaN])('sanitizes malformed judgment counters (%s) before recording events', async (invalid) => {
    const project = createProject({ 'tests/usage.e2e.ts': `import { test } from 'e2e';
      test('judge', async ({ agent }) => { await agent.assert('ready'); });` });
    const model = createScriptedInstance('test', 'usage', async () => ({
      ...scriptedResult([{ type: 'text', text: JSON.stringify(judgment(true, 'ready')) }], 'stop'),
      usage: { inputTokens: { total: invalid }, outputTokens: { total: 3 } },
      providerMetadata: { gateway: { cost: '0.25' } },
    }));
    try {
      const outcome = await runExisting(project, { appUrl: 'http://127.0.0.1:4599', config: {
        targets: [{ name: 'fake', engine: fakeEngine() }], agents: { default: { model } }, cache: 'off',
      } });
      expect(outcome.status).toBe('passed');
      assertValidReport(outcome.report);
      assertValidReport(JSON.parse(readFileSync(path.join(project.dir, '.e2e/report.json'), 'utf8')));
      const step = outcome.results[0]!.attempts[0]!.steps[0]!;
      expect(step.events.find((event) => event.kind === 'model')?.count).toBe(3);
      expect(step.model).toMatchObject({ calls: 1, inputTokens: 0, outputTokens: 3, peakTokensPerCall: 3,
        tokenAccounting: 'adapter-upper-bound', estimatedCostUsd: 0.25 });
    } finally {
      project.cleanup();
    }
  });

  it('retains billed tokens, cost, and provider accounting across rejected-then-repaired and terminal MODEL_OUTPUT_INVALID judgments', async () => {
    const project = createProject({
      'tests/invalid-usage.e2e.ts': `import { test } from 'e2e';
      test('repaired assert', async ({ agent }) => {
        await agent.assert('repaired');
      });
      test('terminal assert', async ({ agent }) => {
        await agent.assert('terminal');
      });`,
    });
    const responses = [
      {
        text: JSON.stringify({ protocolVersion: 'agent-judgment-1', result: true }),
        input: 300,
        output: 60,
        cacheRead: 100,
        cacheWrite: 20,
        cost: '0.01',
      },
      {
        text: JSON.stringify(judgment(true, 'ready')),
        input: 200,
        output: 40,
        cacheRead: 50,
        cacheWrite: 0,
        cost: '0.005',
      },
      {
        text: 'not valid json',
        input: 120,
        output: 30,
        cacheRead: 0,
        cacheWrite: 0,
        cost: '0.003',
      },
      {
        text: JSON.stringify({ protocolVersion: 'agent-judgment-1', result: false }),
        input: 180,
        output: 25,
        cacheRead: 0,
        cacheWrite: 0,
        cost: '0.004',
      },
    ];
    let index = 0;
    const model = createScriptedInstance('test', 'usage', async () => {
      const next = responses[index++]!;
      return {
        ...scriptedResult([{ type: 'text', text: next.text }], 'stop'),
        usage: {
          inputTokens: {
            total: next.input,
            noCache: next.input - next.cacheRead,
            cacheRead: next.cacheRead,
            cacheWrite: next.cacheWrite,
          },
          outputTokens: { total: next.output, text: next.output, reasoning: 0 },
        },
        providerMetadata: { gateway: { cost: next.cost } },
      };
    });
    try {
      const outcome = await runExisting(project, {
        appUrl: 'http://127.0.0.1:4599',
        config: {
          targets: [{ name: 'fake', engine: fakeEngine() }],
          agents: { default: { model } },
          cache: 'off',
        },
      });
      assertValidReport(outcome.report);
      assertValidReport(JSON.parse(readFileSync(path.join(project.dir, '.e2e/report.json'), 'utf8')));

      const repaired = resultByTitle(outcome, 'repaired assert');
      expect(repaired.status).toBe('passed');
      const repairedStep = repaired.attempts[0]!.steps[0]!;
      expect(repairedStep.model).toMatchObject({
        calls: 2,
        inputTokens: 500,
        outputTokens: 100,
        peakTokensPerCall: 360,
        cacheReadTokens: 150,
        cacheWriteTokens: 20,
        tokenAccounting: 'provider',
        estimatedCostUsd: 0.015,
      });
      expect(repairedStep.events.filter((event) => event.kind === 'model')).toMatchObject([
        { status: 'passed', count: 360, inputTokens: 300, outputTokens: 60 },
        { status: 'passed', count: 240, inputTokens: 200, outputTokens: 40 },
      ]);
      expect(repairedStep.events.filter((event) => event.kind === 'schema')).toHaveLength(1);

      const terminal = resultByTitle(outcome, 'terminal assert');
      expect(terminal.status).toBe('failed');
      expect(terminal.attempts[0]!.error?.code).toBe('MODEL_OUTPUT_INVALID');
      const terminalStep = terminal.attempts[0]!.steps[0]!;
      expect(terminalStep.model).toMatchObject({
        calls: 2,
        inputTokens: 300,
        outputTokens: 55,
        peakTokensPerCall: 205,
        tokenAccounting: 'provider',
        estimatedCostUsd: 0.007,
      });
      expect(terminalStep.events.filter((event) => event.kind === 'schema')).toHaveLength(2);
    } finally {
      project.cleanup();
    }
  });
});
