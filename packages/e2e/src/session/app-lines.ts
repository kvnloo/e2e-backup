import type { ResolvedTarget } from '../config/project.ts';
import type { ResolvedService } from '../config/resolve-run.ts';
import type { AutomationSession } from '@e2e-dev/core/lib/run/automation-session';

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
  } else if (openedApp || (ranTest && target.engine.appIdentity !== undefined)) {
    const pinned = target.engine.appIdentity ?? `the app engine ${target.engine.name} launches`;
    lines.push(ranTest ? `App: ${pinned}.` : `App: ${pinned}${howOpened(opened)}`);
  }

  const services = configured.filter((service) => client.services[service.name] !== undefined).map((service) => service.name);
  if (services.length > 0) {
    lines.push(`Services: ${services.join('; ')}. Every session open on this config file that uses one of them shares it.`);
  } else if (base !== undefined) {
    lines.push('Services: none; the app and anything it calls run outside e2e.');
  }

  return lines;
}

function howOpened(opened: readonly string[]): string {
  if (opened.length === 0) return ', launched fresh.';
  return `; ${opened.map((line) => /[.!?]$/.test(line) ? line : `${line}.`).join(' ')}`;
}
