/**
 * The runner's standalone worker for `e2e mcp`: a one-shot live session with
 * artifacts under `results/mcp/`, which may run one collected test
 * (`open_session {test}`).
 */

import { createAgentCacheContext } from '@e2e-dev/core/lib/cache/context';
import { storedRecordingsFor } from '@e2e-dev/core/lib/cache/rekeyed';
import { ConfigurationError, type SerializedError } from '@e2e-dev/core/lib/internal/errors';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import { createFixtures } from '@e2e-dev/core/lib/run/fixtures';
import { WrittenScreenshots } from '@e2e-dev/core/lib/run/screenshots';
import { targetIdentity } from '@e2e-dev/core/lib/run/sessions';
import { openWorker, type StandaloneHost, type StandaloneHostOptions } from '@e2e-dev/core/lib/run/standalone';
import type { StandaloneAttempt, StandaloneSessionOptions } from '@e2e-dev/core/lib/run/standalone-attempt';
import { holdSecretRegistry } from '@e2e-dev/core/lib/secrets';
import { TargetExecutor } from '../run/execute.ts';
import { createStandaloneTestRun, type StandaloneTest, type StandaloneTestRun } from '../run/standalone-test.ts';

export interface StandaloneAttemptOptions extends StandaloneHostOptions, StandaloneSessionOptions {
  /**
   * The collected test the attempt runs (`open_session {test}`): the attempt
   * takes its identity, agent context, and replay cache, and exposes the run
   * as `test`.
   */
  readonly test?: StandaloneTest | undefined;
}

/** MCP's attempt, with the test it runs when its options named one. */
export interface OneShotAttempt extends StandaloneAttempt {
  readonly test: StandaloneTestRun | undefined;
}

/**
 * The refusal of an engine instance another owner in this process holds,
 * such as a `launch()` host. `SessionHost` refuses an engine one of its own
 * open sessions drives first, naming that session.
 */
export function engineInUse(target: string): ConfigurationError {
  return new ConfigurationError(
    'ENGINE_IN_USE',
    `the engine instance of target "${target}" belongs to another e2e host or session in this process, such as a launch() host from @e2e-dev/core; close it first, or create the engine in the config or a file it imports by path`,
  );
}

/**
 * MCP's one attempt on a worker of its own, closed together. The teardown of a
 * test the attempt ran drives the app, so it runs before the host's close
 * cancels the attempt's operations.
 */
export async function openStandaloneAttempt(options: StandaloneAttemptOptions): Promise<OneShotAttempt> {
  const { config, target, test } = options;
  const releaseRegistry = holdSecretRegistry(config);
  let host: StandaloneHost<TargetExecutor>;
  try {
    host = await openWorker(options, {
      // A session that runs a collected test first is a test run: the test must not reach what only a live session may.
      liveSession: test === undefined,
      releasesEngineAfterFailedTeardown: true,
      engineInUse: () => engineInUse(target.name),
      sessions: (sessionOptions) => new TargetExecutor({ ...sessionOptions, isolated: false }),
      identity: (attemptId) => ({
        testId: test?.pair.test.id ?? `session:${target.name}`,
        segments: ['mcp', `${target.name}-${attemptId}`],
      }),
    });
  } catch (cause) {
    releaseRegistry();
    throw cause;
  }
  try {
    const attempt = await host.openAttempt(options);
    let testRun: StandaloneTestRun | undefined;
    if (test !== undefined) {
      // The test's fixtures have a budget of their own, so a body its timeout
      // cut short cannot drive the session the agent uses afterwards. Its
      // agent steps replay and record as on a run's first attempt, and its
      // screenshots count as written by a run of their own: a baseline one
      // session wrote is compared against in the next, as the next run would.
      // Its agent steps read the test's title, as they do in a run.
      const testBudget = new AttemptBudget(attempt.signal, new Deadline(test.pair.options.timeout));
      const cache = createAgentCacheContext({
        cache: config.cache, projectRoot: config.projectRoot, projectId: config.projectId, testId: test.pair.test.id,
        target: targetIdentity(target), attemptIndex: 0, recordings: storedRecordingsFor(config.cache),
      });
      const { fixtures } = createFixtures({
        ...attempt.fixtureBase,
        attempt: { ...attempt.fixtureBase.attempt, titlePath: test.pair.test.titlePath },
        budget: testBudget,
        agentContext: test.pair.options.agentContext,
        ...(cache === undefined ? {} : { cache }),
        test: { file: test.pair.test.file, titlePath: test.pair.test.titlePath, writtenScreenshots: new WrittenScreenshots(attempt.artifactsDir) },
      });
      testRun = createStandaloneTestRun({
        config, target, executor: host.sessions, runId: attempt.runId, attemptId: attempt.attemptId,
        session: attempt.session, steps: attempt.steps, budget: testBudget, fixtures,
        artifacts: attempt.artifacts.sink, cache, signal: attempt.signal, redact: attempt.redact,
      }, test);
    }
    let closing: Promise<readonly SerializedError[]> | undefined;
    const close = (): Promise<readonly SerializedError[]> => {
      closing ??= (async () => {
        try {
          const torn = (await testRun?.teardown()) ?? [];
          // A test's `beforeAll` failure is a run error too, and was its outcome when the session opened.
          const closed = (await host.close()).filter((error) => testRun === undefined || error.phase !== 'beforeAll');
          return [...torn, ...closed];
        } finally {
          releaseRegistry();
        }
      })();
      return closing;
    };
    return { ...attempt, test: testRun, close };
  } catch (cause) {
    try {
      await host.close();
    } finally {
      releaseRegistry();
    }
    throw cause;
  }
}
