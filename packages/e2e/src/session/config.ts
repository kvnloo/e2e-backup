import path from 'node:path';
import type { Engine } from '@e2e-dev/core/lib/engine/index';
import { discoverConfig, loadConfigModule, missingConfigError } from '../config/load.ts';
import { resolveConfig, type ResolvedRunConfig } from '../config/resolve-run.ts';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { sessionHints, type SessionGateway } from '../session-tools/surface.ts';
import { loadEngine, type EngineLookup, type FactoryRef } from './default-engine.ts';

export interface ProjectOptions {
  readonly cwd: string;
  readonly configPath?: string | undefined;
}

export type LoadedConfig = ResolvedRunConfig & { readonly configPath: string };

export function locateProjectConfig(options: ProjectOptions & { readonly gateway?: SessionGateway | undefined }): string {
  const { configPath } = discoverConfig(options.cwd, options.configPath);
  if (configPath === undefined) {
    const hints = sessionHints(options.gateway ?? 'mcp');
    throw missingConfigError(options.cwd, hints.missingConfigHint, hints.nestedConfigHint);
  }
  return configPath;
}

export type EngineSession = FactoryRef;

export function refuseEngineWithConfig(
  cwd: string,
  configPath: string | undefined,
  gateway: SessionGateway = 'mcp',
  caller?: 'list_apps',
): void {
  const found = discoverConfig(cwd, configPath).configPath;
  if (found === undefined) return;
  if (caller === 'list_apps') {
    throw new ConfigurationError('INVALID_ARGUMENT', `list_apps: engine loads an engine package only where there is no config file, and ${found} exists`);
  }
  const hints = sessionHints(gateway);
  throw new ConfigurationError('INVALID_ARGUMENT', `${hints.openName}: ${hints.engineWithConfig(found)}`);
}

export async function loadDiscoveryEngine(
  options: ProjectOptions & { readonly gateway?: SessionGateway | undefined } & Pick<EngineLookup, 'enginesDir'>,
  ref: FactoryRef,
): Promise<Engine> {
  const gateway = options.gateway ?? 'mcp';
  refuseEngineWithConfig(options.cwd, options.configPath, gateway, 'list_apps');
  return loadEngine(ref, { cwd: options.cwd, enginesDir: options.enginesDir, gateway }, 'list_apps');
}

export async function loadEngineConfig(
  options: ProjectOptions & { readonly env: NodeJS.ProcessEnv; readonly gateway?: SessionGateway | undefined } & Pick<EngineLookup, 'enginesDir'>,
  session: EngineSession,
): Promise<ResolvedRunConfig> {
  const gateway = options.gateway ?? 'mcp';
  refuseEngineWithConfig(options.cwd, options.configPath, gateway);
  const engine = await loadEngine(session, { cwd: options.cwd, enginesDir: options.enginesDir, gateway });
  return resolveConfig(
    { targets: [{ engine }] },
    { projectRoot: path.resolve(options.cwd), env: options.env, outputMode: 'session' },
  );
}

export async function loadProjectConfig(configPath: string, env: NodeJS.ProcessEnv, graph: string): Promise<LoadedConfig> {
  const raw = await loadConfigModule(configPath, { graph });
  return { ...resolveConfig(raw, { projectRoot: path.dirname(configPath), configPath, env, outputMode: 'session' }), configPath };
}
