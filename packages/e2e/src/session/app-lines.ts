/**
 * The app half of `open_session`'s summary: where the app is, and the
 * services the session started, so an agent doesn't need to read the config
 * to learn what's listening. Nothing that may carry a secret is printed:
 * `args` are left out, `env` and `inheritEnv` are named without values, and
 * URLs lose userinfo and query.
 */

import type { ResolvedTarget } from '../config/project.ts';
import type { ResolvedService } from '../config/resolve-run.ts';
import type { AutomationSession } from '@e2e-dev/core/lib/run/automation-session';
import { isRecord } from '@e2e-dev/core/lib/internal/objects';
import { printableUrl } from '@e2e-dev/core/lib/internal/urls';

/** Describe the opened app and the services visible to this session in config order. */
export function appLines(
  target: ResolvedTarget,
  { session, client }: AutomationSession,
  configured: readonly ResolvedService[],
  ranTest: boolean,
  opened: readonly string[],
  openedApp: boolean,
): string[] {
  const base = session.baseUrl;
  const lines: string[] = [];

  if (base !== undefined) {
    const served = target.engine.service === undefined ? '' : ` (served by service "${target.engine.service}")`;
    lines.push(`App: ${base.href}${served}.`);
  } else if (openedApp || (ranTest && session.app.hasOpen)) {
    const pinned = `the app engine ${target.engine.name} launches`;
    lines.push(ranTest ? `App: ${pinned}.` : `App: ${pinned}${howOpened(opened)}`);
  }

  const services = configured.flatMap((service) => {
    const value = client.services[service.name];
    return value === undefined ? [] : [describeService(service, value)];
  });
  if (services.length > 0) {
    lines.push(`Services: ${services.join('; ')}. Every session open on this config file that uses one of them shares it.`);
  } else if (base !== undefined) {
    lines.push('Services: none; the app and anything it calls run outside e2e.');
  }

  return lines;
}

/** How the pinned app opened: the engine's own lines, each a sentence, or "launched fresh" when it logged none. */
function howOpened(opened: readonly string[]): string {
  if (opened.length === 0) return ', launched fresh.';
  return `; ${opened.map((line) => /[.!?]$/.test(line) ? line : `${line}.`).join(' ')}`;
}

/** Leave command arguments and environment values out of the session summary. */
function describeService({ name, server }: ResolvedService, value: unknown): string {
  if (server === undefined) return name;
  const url = isRecord(value) ? value['url'] : undefined;
  const facts = typeof url === 'string' ? [`at ${printableUrl(url)}`] : [];
  if (server.reuseExisting === true) facts.push('reuseExisting: a server already answering there is used instead of starting one');
  const env = typeof server.env === 'function' ? undefined : Object.keys(server.env ?? {});
  if (env === undefined) facts.push('env from a function');
  else if (env.length > 0) facts.push(`env ${env.join(', ')}`);
  if (server.inheritEnv !== undefined && server.inheritEnv.length > 0) facts.push(`inherits ${server.inheritEnv.join(', ')}`);
  if (server.cwd !== undefined) facts.push(`cwd ${server.cwd}`);
  if (server.log !== undefined) facts.push(`log ${server.log}`);
  return `${name}, server ${JSON.stringify(server.executable)} (${facts.join('; ')})`;
}
