/**
 * `createAgent` from `@e2e-dev/core/agent`: another agent over one context,
 * configured in code, beside `context.agent`. `act`, `assert`, `waitFor`,
 * and `extract` behave as they do in a test. With `cache`, `act` replays
 * recorded flows, keyed as a run keys them: the instruction, its params, the
 * app, and the agent, and `act`'s `cacheKey` when given.
 */

import type { AgentContext, AgentSelection } from '../agent/invocation.ts';
import { resolveAgentConfig } from '../config/agent.ts';
import type { ResolvedCacheConfig } from '../config/resolve.ts';
import { AgentError } from '../agent/error.ts';
import { TestError } from '../internal/errors.ts';
import { rejectUnknownKeys } from '../internal/options.ts';
import { lazyBuiltInAgent } from '../run/fixtures.ts';
import { lazily } from '../run/screen-lifecycle.ts';
import { WorkerModels } from '../run/worker-models.ts';
import type { Agent, AgentConfig, AgentTool, CacheStore } from '../types.ts';
import type { AgentConfigEntry } from '../types/agent-config.ts';
import { keyedAgent, keyedCaches } from './agent-cache.ts';
import { contextInternals } from './internals.ts';
import type { CoreContext } from './launch.ts';
import path from 'node:path';

export type {
  ActionEvent, ActionHook, ActionName, ActOptions, ActResult, Agent, AgentConfig, AgentErrorCode, AgentTool, AssertOptions,
  BeforeActionEvent, BeforeActionHook, CacheReadResult, CacheStore, ExtractOptions, ModelInstance, ProviderOptions, VisionMode,
  WaitForOptions,
} from '../types.ts';
// What a custom executor is written against, as the `e2e` entry has it.
export type {
  ExecutorActions, ExecutorAnswer, ExecutorAttempt, ExecutorBudgets, ExecutorExtension, ExecutorImage, ExecutorModelCall, ExecutorNode, ExecutorObservation, ExecutorObserveOptions,
  ExecutorPixels, ExecutorQuestion, ExecutorReadOptions, ExecutorReadResult, ExecutorStep, ExecutorTarget, ExecutorVerb, PointDragResult, PointHit,
  PointTapResult, ReplayedPrefix, ReplayHandOffReason, StepExecutor, StepExecutorContext, StepVerdict, StepVerdictStatus,
} from '../agent/executor.ts';
export type { StepCacheInfo } from '../run/steps.ts';
// The project tools and executor seam an agent is built from, as `e2e/agent` has them.
export * from '../agent/public.ts';

/** Where `act` keeps the flows it recorded, and whether it may write new ones. */
export interface AgentCacheOptions {
  /** The file store's directory, from the `launch` `cwd`; ignored with `store`. */
  readonly dir?: string;
  /** `read-write` (the default) replays and records; `read-only` replays and never writes. */
  readonly mode?: 'read-write' | 'read-only';
  /** A custom store in place of the file store, the seam a shared cache plugs into. */
  readonly store?: CacheStore;
  /**
   * Replays only: `act` never calls the model. A recording that no longer
   * replays fails its step with `REPLAY_STALE`, a step with no replayable
   * recording with `REPLAY_MISSING`, and nothing is written.
   */
  readonly strict?: boolean;
}

/**
 * The agent's model, budgets, and context, as an `agents` entry of a config
 * takes them, plus what only a program sets. Each tool is a `defineTool`
 * value: a program starts no services for a tool factory to read.
 */
export type CreateAgentOptions = AgentConfigEntry<AgentTool> & {
  /** Replays recorded `act` flows. */
  readonly cache?: AgentCacheOptions;
};

const AGENT_NAME = 'agent';

/** Creates an agent over `context` with its own model and options. */
export function createAgent(context: CoreContext, options: CreateAgentOptions): Agent {
  const internals = contextInternals(context);
  if (typeof options !== 'object' || options === null) throw new TestError('INVALID_ARGUMENT', 'createAgent options must be an object with a model');
  const { cache, ...entry } = options;
  const resolved = resolveAgentConfig(entry as AgentConfig, 'createAgent', { allowToolFactories: false });
  const { config, attempt, target } = internals;
  const cacheConfig = cache === undefined ? undefined : resolveAgentCache(cache, config.projectRoot);
  // A missing model fails the first call that needs one, as `MODEL_UNAVAILABLE`, never the construction.
  const models = new WorkerModels(() => undefined);
  const tools = () => attempt.agentRuntime.withEngineTools(resolved.tools, 'createAgent');
  const selection: AgentSelection = {
    name: AGENT_NAME,
    config: resolved,
    executor: resolved.executor ?? lazyBuiltInAgent(resolved, tools),
    customExecutor: resolved.executor !== undefined,
    judge: lazily(() => models.judge(resolved, AGENT_NAME, attempt.agentRuntime.attempt)),
    agentContext: resolved.context,
    ...(resolved.executor === undefined ? { tools } : {}),
  };
  const { cache: _contextCache, ...shared } = attempt.agentRuntime;
  const base: AgentContext = {
    ...shared,
    select: (requested) => {
      if (requested !== undefined) throw new TestError('INVALID_ARGUMENT', 'an agent createAgent made takes no agent option: create another agent for another configuration');
      if (resolved.model === undefined && resolved.executor === undefined) {
        throw new AgentError('MODEL_UNAVAILABLE', "the agent has no model: pass one to createAgent, an AI SDK model instance such as createAgent(context, { model: gateway('openai/gpt-6-luna-fast') })");
      }
      models.preflight(resolved, AGENT_NAME);
      return selection;
    },
    reportUnservedModel: models.unservedModel,
  };

  // One cache context per key; all settle when the context is disposed of.
  const caches = keyedCaches(cacheConfig, config.projectRoot, target);
  if (cacheConfig !== undefined) internals.closers.push(() => caches.settle(internals.settlement()));
  return keyedAgent(base, caches);
}

/** The cache options as the replay cache reads them: the file store under the project root unless a store replaces it. */
function resolveAgentCache(cache: AgentCacheOptions, projectRoot: string): ResolvedCacheConfig {
  if (typeof cache !== 'object' || cache === null) throw new TestError('INVALID_ARGUMENT', 'createAgent cache must be an object such as { dir: ".e2e/cache" }');
  rejectUnknownKeys('createAgent cache', cache, ['dir', 'mode', 'store', 'strict'], 'INVALID_ARGUMENT');
  const mode = cache.mode ?? 'read-write';
  if (mode !== 'read-write' && mode !== 'read-only') throw new TestError('INVALID_ARGUMENT', 'createAgent cache.mode must be "read-write" or "read-only"');
  if (cache.dir !== undefined && (typeof cache.dir !== 'string' || cache.dir.trim() === '')) throw new TestError('INVALID_ARGUMENT', 'createAgent cache.dir must be a non-empty path');
  if (cache.strict !== undefined && typeof cache.strict !== 'boolean') throw new TestError('INVALID_ARGUMENT', 'createAgent cache.strict must be a boolean');
  return {
    mode,
    store: cache.store,
    dir: path.resolve(projectRoot, cache.dir ?? path.join('.e2e', 'cache')),
    strict: cache.strict === true ? { config: true, flag: false } : false,
  };
}
