/** MCP owns standalone sessions. Attaching to a worker never starts or stops these resources. */
import { checkAgentTools } from '@e2e-dev/core/lib/config/agent';
import { classifyError, errorMessage, serializeError, type SerializedError } from '@e2e-dev/core/lib/internal/errors';
import { NEVER_ABORTS } from '@e2e-dev/core/lib/internal/time';
import { launchSession, type AutomationSession } from '@e2e-dev/core/lib/run/automation-session';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { startHost, type StandaloneHost, type StandaloneHostOptions } from '@e2e-dev/core/lib/run/standalone';
import { holdSecretRegistry } from '@e2e-dev/core/lib/secrets';
import type { ResolvedTarget } from '../config/project.ts';
import { requiredServices, type ResolvedRunConfig } from '../config/resolve-run.ts';
import { AttemptGuestSessions } from '../run/guests.ts';
import { outputLayout } from '../run/output.ts';
import type { SharedProcesses } from '../run/process-pool.ts';
import { combineServices, copyServiceValues, NO_SERVICES, startServices, type RunServices } from '../run/services.ts';
import { createStandaloneTestRun, type StandaloneTest, type StandaloneTestRun } from '../run/standalone-test.ts';

interface SessionOptions {
  readonly config: ResolvedRunConfig;
  readonly target: ResolvedTarget;
  readonly headed: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly services?: { file: string; pool: SharedProcesses<RunServices> };
  readonly notice?: StandaloneHostOptions['notice'];
  readonly test?: StandaloneTest | undefined;
}

export interface StandaloneSession {
  readonly automation: AutomationSession;
  readonly test: StandaloneTestRun | undefined;
  close(): Promise<readonly SerializedError[]>;
}

/** Failed opens and normal closes release the same resources in reverse order. */
export async function openStandaloneSession(options: SessionOptions): Promise<StandaloneSession> {
  const { config, target, test, signal, headed, notice } = options;
  let releaseRegistry: (() => void) | undefined;
  let services = NO_SERVICES;
  let host: StandaloneHost | undefined;
  let automation: AutomationSession | undefined;
  let guests: AttemptGuestSessions | undefined;
  let testRun: StandaloneTestRun | undefined;
  const errors: SerializedError[] = [];
  const failure = (cause: unknown) => errors.push(serializeError(classifyError(cause), { phase: 'cleanup', projectRoot: config.projectRoot, redact: processSecrets.redact }));
  const finish = async () => {
    // Hooks can still drive the app. Guest secrets must cover the last primary download.
    try { if (testRun) errors.push(...await testRun.teardown()); } catch (cause) { failure(cause); }
    try { if (guests) for (const cause of await guests.settle('passed')) failure(cause); } catch (cause) { failure(cause); }
    try { if (automation) errors.push(...await automation.close()); } catch (cause) { failure(cause); }
    try { if (host) errors.push(...await host.close()); } catch (cause) { failure(cause); }
    try { await services.stop(failure); } catch (cause) { failure(cause); }
    guests?.[Symbol.dispose]();
    releaseRegistry?.();
    return errors;
  };
  let closing: Promise<readonly SerializedError[]> | undefined;
  const close = () => closing ??= finish();
  try {
    // Only the services this target needs start, each shared with every
    // session on the config file that needs it, even if the config changed
    // between opens. They start in config order, so a server's env function
    // reads the ones before it.
    if (options.services) {
      const held: RunServices[] = [];
      const priorNames: string[] = [];
      services = combineServices(held);
      for (const service of requiredServices(config.services, [target])) {
        const prior = copyServiceValues(services.wire, services.call);
        const key = `${options.services.file}\0${service.name}\0${priorNames.join(',')}`;
        held.push(await options.services.pool.acquire(key, (scope, exited) =>
          startServices([service], scope, NEVER_ABORTS, {
            starting: () => undefined,
            ready: (name, ms) => notice?.('service', `"${name}" started in ${ms} ms`),
            stopFailed: (cause) => notice?.('service', `cleanup after a failed start: ${errorMessage(cause)}`, 'warning'),
          }, {
            registry: config,
            prior,
            runtime: {
              projectRoot: config.projectRoot, ci: config.ci, env: options.env,
              notice: (message) => notice?.('service', processSecrets.redact(message)),
              onUnexpectedExit: (_service, cause) => {
                // The pool lets go first, so a session opened on hearing of the exit starts the server afresh.
                exited();
                notice?.('service', processSecrets.redact(cause.message), 'warning');
              },
            },
          }), signal));
        services = combineServices(held);
        priorNames.push(service.name);
      }
    }
    const values = copyServiceValues(services.wire, services.call);
    checkAgentTools(config.agents, values);
    releaseRegistry = holdSecretRegistry(config);
    host = await startHost({
      config, target, headed, signal, services: values,
      ...(notice && { notice }),
    });
    automation = await launchSession(host, {
      signal, timeoutMs: options.timeoutMs, agent: test?.pair.agent,
      output: (id) => ({
        testId: test?.pair.test.id ?? `session:${target.name}`, segments: ['mcp', `${target.name}-${id}`],
        artifactsRoot: outputLayout(config.output).results, store: config.artifactStore,
      }),
    });
    if (test) {
      guests = new AttemptGuestSessions(automation.steps, automation.artifacts, { keep: undefined, videoPrefix: '', cleanupTimeout: config.cleanupTimeout });
      testRun = createStandaloneTestRun(automation, test, {
        config, target, headed, engine: host.engine, guests,
        onLaunchCleanup: (error) => errors.push(error),
        notice: (message) => notice?.(target.name, message),
      });
    }
    return { automation, test: testRun, close };
  } catch (cause) {
    for (const error of await close()) notice?.(target.name, error.message, 'warning');
    throw cause;
  }
}
