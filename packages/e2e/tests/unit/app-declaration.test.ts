import { describe, expect, it } from 'vitest';
import { defineEngine, type EngineAppDeclaration } from '@e2e-dev/core/lib/engine/index';
import { checkTargetApp } from '@e2e-dev/core/lib/config/app';
import { idleStart } from '../helpers/fake-engine.ts';

/** An engine that navigates (so `linkBase` is allowed) and records what its `validate` saw. */
function recordingEngine(seen: EngineAppDeclaration[]) {
  return defineEngine({
    name: 'recording',
    version: '1.0.0',
    spiVersion: 2,
    platform: 'fake',
    start: idleStart,
    navigate: async () => undefined,
    validate: (app) => void seen.push(app),
  });
}

describe('EngineApp.declared', () => {
  it('hands the engine every app field but the app process core runs', () => {
    const seen: EngineAppDeclaration[] = [];
    const checked = checkTargetApp('phone', recordingEngine(seen), {
      bundleId: 'com.example.app',
      appPath: 'build/App.app',
      linkBase: 'example://',
      identity: 'example-app',
      environment: 'staging',
      launchArguments: ['--fast'],
      permissions: { camera: 'grant', location: undefined },
      command: { executable: 'serve' },
      readyUrl: 'http://localhost:4000/health',
    });
    const expected = {
      bundleId: 'com.example.app',
      appPath: 'build/App.app',
      linkBase: 'example://',
      identity: 'example-app',
      environment: 'staging',
      launchArguments: ['--fast'],
      permissions: { camera: 'grant' },
    };
    expect(seen).toEqual([expected]);
    expect(checked.declared).toEqual(expected);
  });
});

describe('app.basicAuth', () => {
  const engine = recordingEngine([]);

  it.each([
    ['a string', 'user:hunter2', 'string'],
    ['a number', 1234, 'number'],
    ['null', null, 'null'],
    ['an array', ['user', 'hunter2'], 'an array'],
  ])('names only the type of %s, never the value', (_name, basicAuth, type) => {
    let message = '';
    try {
      checkTargetApp('web', engine, { url: 'https://app.example.com', basicAuth });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(`target "web" app.basicAuth must be an object of { username, password }, got ${type}`);
    expect(message).not.toContain('hunter2');
    expect(message).not.toContain('1234');
  });
});
