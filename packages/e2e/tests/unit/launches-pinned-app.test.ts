/**
 * Which targets an MCP session and explore launch before their first
 * observation: one with no URL whose engine relaunches an app it has, never
 * a browser left with no page to open.
 */

import { describe, expect, it } from 'vitest';
import { defineEngine, type Engine, type EngineDisposable } from '@e2e-dev/core/lib/engine/index';
import { launchesPinnedApp } from '@e2e-dev/core/lib/config/targets';
import type { TargetApp } from '@e2e-dev/core/lib/types';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import { idleStart } from '../helpers/fake-engine.ts';

const restart = async (): Promise<void> => undefined;
const navigate = async (): Promise<void> => undefined;

function target(extra: Partial<Engine<EngineDisposable, undefined>>, app?: TargetApp) {
  const engine = defineEngine({ name: 'toy', version: '1.0.0', spiVersion: 2, platform: 'toy', start: idleStart, ...extra });
  const config = resolveConfig({ targets: [{ name: 'toy', engine, ...(app === undefined ? {} : { app }) }], cache: 'off' }, { projectRoot: process.cwd(), env: {} });
  return config.targets[0]!;
}

describe('launchesPinnedApp', () => {
  it('leaves a browser with no URL alone: it restarts, but has nothing to open', () => {
    expect(launchesPinnedApp(target({ navigate, restart }))).toBe(false);
  });

  it('launches the app a device target pins, though the engine navigates to links', () => {
    expect(launchesPinnedApp(target({ navigate, restart }, { bundleId: 'com.example.app' }))).toBe(true);
    expect(launchesPinnedApp(target({ navigate, restart }, { appPath: 'build/App.app' }))).toBe(true);
  });

  it('launches the app of an engine that cannot navigate, which its restart relaunches itself', () => {
    expect(launchesPinnedApp(target({ restart }))).toBe(true);
  });

  it('opens the URL of a target that has one, and launches nothing on an engine with no restart', () => {
    expect(launchesPinnedApp(target({ navigate, restart }, { url: 'https://app.example.com' }))).toBe(false);
    expect(launchesPinnedApp(target({ navigate }, { bundleId: 'com.example.app' }))).toBe(false);
  });
});
