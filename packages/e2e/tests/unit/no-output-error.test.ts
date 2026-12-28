import { describe, expect, it } from 'vitest';
import { isAgentError } from '@e2e-dev/core/lib/agent/error';
import { createModelAdapter } from '@e2e-dev/core/lib/agent/model/sdk';
import type { ModelCall } from '@e2e-dev/core/lib/agent/model/adapter';
import type { ModelInstance } from '@e2e-dev/core/lib/types';
import { createScriptedInstance, scriptedResult } from '../helpers/scripted-model.ts';

function adapter(model: ModelInstance) {
  return createModelAdapter({ provider: model.provider, id: model.modelId, model });
}

function call(structured: boolean, validate: ModelCall<unknown>['validate'] = (value) => ({ ok: true as const, value })): ModelCall<unknown> {
  return {
    system: 's',
    prompt: 'p',
    schemaName: 'agent-extract-2',
    schema: structured ? { type: 'object' } : undefined,
    validate,
    maxOutputTokens: 16,
    maxInputTokens: 64_000,
    timeoutMs: 10_000,
    signal: new AbortController().signal,
  };
}

async function generateError(model: ModelInstance, structured = true): Promise<unknown> {
  return adapter(model)
    .generate(call(structured))
    .then(
      () => {
        throw new Error('expected the empty call to throw');
      },
      (cause: unknown) => cause,
    );
}

describe('empty and invalid model output', () => {
  it('structured call: empty output on a length finish returns an invalid result with provider usage', async () => {
    const model = createScriptedInstance('fake', 'scripted', async () => ({
      ...scriptedResult([], 'length'),
      providerMetadata: { gateway: { cost: '0.015' } },
    }));
    const result = await adapter(model).generate(call(true));

    expect(result).toMatchObject({
      ok: false,
      issue: expect.stringContaining('max_tokens'),
      rawText: undefined,
      usage: { inputTokens: 100, outputTokens: 20, accounting: 'provider', estimatedCostUsd: 0.015 },
    });
  });

  it('structured call: an error finish stays MODEL_PROVIDER_FAILED', async () => {
    const model = createScriptedInstance('fake', 'scripted', async () => scriptedResult([], 'error'));
    const error = await generateError(model);

    expect(isAgentError(error)).toBe(true);
    expect(error).toMatchObject({ code: 'MODEL_PROVIDER_FAILED', category: 'infrastructure' });
    expect((error as Error).message).toContain('error finish (raw finish reason: error)');
  });

  it('structured call: an empty content-filter finish is MODEL_REFUSED', async () => {
    const model = createScriptedInstance('fake', 'scripted', async () => scriptedResult([], 'content-filter'));
    const error = await generateError(model);

    expect(isAgentError(error)).toBe(true);
    expect(error).toMatchObject({ code: 'MODEL_REFUSED', category: 'test' });
  });

  it('structured call: tool-calls with text keeps the raw text and usage on the invalid result', async () => {
    const model = createScriptedInstance('fake', 'scripted', async () =>
      scriptedResult([{ type: 'text', text: '{"a":1}' }], 'tool-calls'),
    );
    const result = await adapter(model).generate(call(true));

    expect(result).toMatchObject({
      ok: false,
      rawText: '{"a":1}',
      usage: { inputTokens: 100, outputTokens: 20, accounting: 'provider' },
    });
  });

  it('structured call: invalid JSON or failed protocol validation returns provider usage, cost, and reasoning', async () => {
    const model = createScriptedInstance('fake', 'scripted', async () => ({
      ...scriptedResult(
        [{ type: 'reasoning', text: 'checking screen' }, { type: 'text', text: '{"wrong":true}' }],
        'stop',
      ),
      usage: {
        inputTokens: { total: 240, noCache: 200, cacheRead: 40, cacheWrite: 10 },
        outputTokens: { total: 35, text: 25, reasoning: 10 },
      },
      providerMetadata: { gateway: { cost: '0.004' } },
    }));
    const result = await adapter(model).generate(
      call(true, () => ({ ok: false as const, issue: 'unknown protocolVersion' })),
    );

    expect(result).toEqual({
      ok: false,
      issue: 'unknown protocolVersion',
      rawText: '{"wrong":true}',
      reasoning: 'checking screen',
      usage: {
        inputTokens: 240,
        outputTokens: 35,
        cacheReadTokens: 40,
        cacheWriteTokens: 10,
        accounting: 'provider',
        estimatedCostUsd: 0.004,
      },
    });
  });

  it('plain call: an error finish is MODEL_PROVIDER_FAILED', async () => {
    const model = createScriptedInstance('fake', 'scripted', async () => scriptedResult([], 'error'));
    const error = await generateError(model, false);

    expect(error).toMatchObject({ code: 'MODEL_PROVIDER_FAILED', category: 'infrastructure' });
    expect((error as Error).message).toContain('error finish (raw finish reason: error)');
  });

  it('plain call: a finished reply that is not JSON returns an invalid result with its text and usage', async () => {
    const model = createScriptedInstance('fake', 'scripted', async () => ({
      ...scriptedResult([{ type: 'text', text: 'OK' }], 'stop'),
      providerMetadata: { gateway: { cost: '0.002' } },
    }));
    const result = await adapter(model).generate(call(false));

    expect(result).toMatchObject({
      ok: false,
      rawText: 'OK',
      usage: { inputTokens: 100, outputTokens: 20, accounting: 'provider', estimatedCostUsd: 0.002 },
    });
  });
});
