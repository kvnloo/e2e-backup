import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { loadAiSdk } from '@e2e-dev/core/lib/agent/ai-sdk';
import type { ExecutorObservation } from '@e2e-dev/core/lib/agent/executor';
import { ScreenPresenter } from '@e2e-dev/core/lib/agent/screen-update';
import { EngineError } from '@e2e-dev/core/engine';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { createSessionCatalog } from '../../src/session-tools/catalog.ts';
import { captureFailureEvidence } from '../../src/run/failure-evidence.ts';
import { invokeTool } from '../../src/session-tools/tools.ts';
import { fakeExecutorContext } from '../helpers/fake-executor-context.ts';

const extra = { signal: new AbortController().signal };

const SCREEN: ExecutorObservation = { revision: 'r1', text: '#n1 button "Submit"', truncated: false, viewport: { width: 1280, height: 720 } };
const NODE = { ref: { id: 'n1', revision: 'r1' }, role: 'button', name: 'Submit', states: { hidden: false } };

beforeAll(async () => {
  await loadAiSdk();
});

function catalog(options: { readonly fileApp: boolean; readonly denied?: string }) {
  const { context } = fakeExecutorContext();
  const observe = vi.fn(async (): Promise<ExecutorObservation> => {
    if (options.denied !== undefined) throw new ConfigurationError('POLICY_DENIED', options.denied);
    return SCREEN;
  });
  const screenshot = vi.fn(async () => 'shot.png');
  const readAllNow = vi.fn(async () => [NODE]);
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'e2e-screen-policy-'));
  const { tools } = createSessionCatalog({
    context: { ...context, observe },
    screen: new ScreenPresenter(),
    locator: { forAgent: () => ({ readAllNow }), operation: () => ({ signal: extra.signal, timeoutMs: 1_000, origin: 'test' }) } as never,
    session: { artifacts: { screenshot }, fileApp: options.fileApp, windows: { addressable: false, list: async () => ({ screens: [], activeId: undefined, primaryId: undefined }), focus: async () => undefined } },
    tools: {},
    redaction: { redact: (text) => text, redactCut: (text) => text },
    projectRoot,
    attemptDir: path.join(projectRoot, '.e2e', 'results', 'attempt'),
    recorder: undefined,
    warn: () => undefined,
  });
  return { tools, screenshot, observe, readAllNow, cleanup: () => rmSync(projectRoot, { recursive: true, force: true }) };
}

describe('screenshot with a path', () => {
  it('is refused, and nothing captured, for a file app', async () => {
    const { tools, screenshot, cleanup } = catalog({ fileApp: true });
    try {
      const result = await invokeTool('screenshot', tools['screenshot']!, { path: 'shots/home.png' }, extra).catch((cause: unknown) => cause);
      expect(JSON.stringify(result)).toContain('POLICY_DENIED');
      expect(screenshot).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it('reaches the engine for any other app', async () => {
    const { tools, screenshot, cleanup } = catalog({ fileApp: false });
    try {
      await invokeTool('screenshot', tools['screenshot']!, { path: 'shots/home.png' }, extra).catch(() => undefined);
      expect(screenshot).toHaveBeenCalledOnce();
    } finally {
      cleanup();
    }
  });
});

describe('locate', () => {
  it('is refused on a file outside the app without reading live nodes', async () => {
    const { tools, readAllNow, cleanup } = catalog({ fileApp: true, denied: 'navigated outside the app' });
    try {
      await expect(invokeTool('locate', tools['locate']!, { role: 'button', name: 'Submit' }, extra)).rejects.toMatchObject({
        code: 'POLICY_DENIED',
        message: expect.stringContaining('navigated outside the app'),
      });
      expect(readAllNow).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it('returns the matching nodes on a screen the model may read', async () => {
    const { tools, readAllNow, observe, cleanup } = catalog({ fileApp: false });
    try {
      const result = await invokeTool('locate', tools['locate']!, { role: 'button', name: 'Submit' }, extra);
      expect(JSON.stringify(result)).toContain('Submit');
      expect(readAllNow).toHaveBeenCalledOnce();
      expect(observe).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it('is refused when a file app leaves its directory while live nodes are read', async () => {
    const { context } = fakeExecutorContext();
    let calls = 0;
    const observe = vi.fn(async (): Promise<ExecutorObservation> => {
      calls += 1;
      if (calls > 1) throw new ConfigurationError('POLICY_DENIED', 'navigated outside the app');
      return SCREEN;
    });
    const projectRoot = mkdtempSync(path.join(tmpdir(), 'e2e-screen-policy-'));
    try {
      const { tools } = createSessionCatalog({
        context: { ...context, observe },
        screen: new ScreenPresenter(),
        locator: { forAgent: () => ({ readAllNow: vi.fn(async () => [NODE]) }), operation: () => ({ signal: extra.signal, timeoutMs: 1_000, origin: 'test' }) } as never,
        session: { artifacts: { screenshot: vi.fn(async () => 'shot.png') }, fileApp: true, windows: { addressable: false, list: async () => ({ screens: [], activeId: undefined, primaryId: undefined }), focus: async () => undefined } },
        tools: {},
        redaction: { redact: (text) => text, redactCut: (text) => text },
        projectRoot,
        attemptDir: path.join(projectRoot, '.e2e', 'results', 'attempt'),
        recorder: undefined,
        warn: () => undefined,
      });
      await expect(invokeTool('locate', tools['locate']!, { role: 'button', name: 'Submit' }, extra)).rejects.toMatchObject({
        code: 'POLICY_DENIED',
        message: expect.stringContaining('navigated outside the app'),
      });
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('failure screenshots', () => {
  const capture = async (failure?: Error, fileApp = false) => {
    const screenshot = vi.fn(async () => 'screenshots/001-failure.png');
    const observe = vi.fn(async () => { throw failure ?? new ConfigurationError('UNSUPPORTED_CAPABILITY', 'no observation'); });
    const dir = mkdtempSync(path.join(tmpdir(), 'e2e-fail-ev-'));
    try {
      const evidence = await captureFailureEvidence({
        session: { fileApp, hasObserve: failure !== undefined, observe, artifacts: { screenshot } } as never,
        error: new ConfigurationError('ASSERTION_FAILED', 'failed'),
        ownStep: true,
        ledger: new SecretLedger(),
        config: { limits: { maxObservationBytes: 10_000 } } as never,
        artifacts: { dir, register: (_kind, relative) => relative, link: (kind) => kind },
        operation: (signal, timeoutMs) => ({ signal, timeoutMs, origin: 'test' }),
        interrupt: extra.signal,
      });
      return { evidence, observe, screenshot };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('takes no screenshot when observation is denied', async () => {
    const { evidence, observe, screenshot } = await capture(new ConfigurationError('POLICY_DENIED', 'outside the app'));
    expect(observe).toHaveBeenCalledOnce();
    expect(evidence).toBeUndefined();
    expect(screenshot).not.toHaveBeenCalled();
  });

  it.each([new Error('page crashed'), new EngineError('OPERATION_TIMEOUT', 'observation timed out', { retryable: false })])(
    'takes no screenshot after %s on a file app',
    async (error) => {
      const { evidence, observe, screenshot } = await capture(error, true);
      expect(observe).toHaveBeenCalledOnce();
      expect(evidence).toBeUndefined();
      expect(screenshot).not.toHaveBeenCalled();
    },
  );

  it.each([new Error('page crashed'), new EngineError('OPERATION_TIMEOUT', 'observation timed out', { retryable: false })])(
    'still captures a failure screenshot after %s on any other app',
    async (error) => {
      const { evidence } = await capture(error);
      expect(evidence).toEqual({ screenshot: 'screenshots/001-failure.png' });
    },
  );

  it('still takes a failure screenshot on a handle without observe capability', async () => {
    const { evidence, observe, screenshot } = await capture();
    expect(observe).not.toHaveBeenCalled();
    expect(screenshot).toHaveBeenCalledOnce();
    expect(evidence).toEqual({ screenshot: 'screenshots/001-failure.png' });
  });
});
