/**
 * `createTest(config)` runtime identity, type-checking of generated scaffolds,
 * and end-to-end execution when `fixtures/test.ts` imports `e2e.config.ts`
 * (including `secrets.get()`, `--config <other>`, Bun, and fresh-graph reloads).
 */

import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTest, defineConfig, test as baseTest } from '../../src/index.ts';
import { defineEngine } from '../../src/engine/index.ts';

const execFileAsync = promisify(execFile);
const hasBun = spawnSync('bun', ['--version'], { stdio: 'ignore' }).status === 0;
const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const REPO_ROOT = path.resolve(PACKAGE_ROOT, '../..');
const CLI = path.join(PACKAGE_ROOT, 'dist', 'cli', 'bin.js');
const TSC = path.join(REPO_ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');

const loaderModule = '../../dist/config/load.js';
const { loadConfigModule } = (await import(loaderModule)) as typeof import('../../src/config/load.ts');
const resolveModule = '../../dist/config/resolve-run.js';
const { resolveConfig } = (await import(resolveModule)) as typeof import('../../src/config/resolve-run.ts');
const collectModule = '../../dist/collect/collect.js';
const { collect } = (await import(collectModule)) as typeof import('../../src/collect/collect.ts');
const secretsModule = '@e2e-dev/core/lib/secrets';
const { setSecretRegistry } = (await import(secretsModule)) as typeof import('@e2e-dev/core/lib/secrets');

let dir: string;

function linkPackages(...names: readonly string[]): void {
  for (const name of names) {
    const target = path.join(dir, 'node_modules', ...(name === 'e2e' ? [name] : ['@e2e-dev', name]));
    mkdirSync(path.dirname(target), { recursive: true });
    symlinkSync(path.resolve(PACKAGE_ROOT, '..', name), target, 'junction');
  }
}

function linkModules(...names: readonly string[]): void {
  for (const name of names) {
    const target = path.join(dir, 'node_modules', name);
    mkdirSync(path.dirname(target), { recursive: true });
    symlinkSync(path.join(PACKAGE_ROOT, 'node_modules', name), target, 'junction');
  }
}

function write(files: Readonly<Record<string, string>>): void {
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(dir, relative);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-create-test-'));
});

afterEach(() => {
  setSecretRegistry(undefined);
  rmSync(dir, { recursive: true, force: true });
});

describe('createTest', () => {
  it('returns the same runtime test function as e2e', () => {
    const engine = defineEngine({ name: 'local', version: '1.0.0', spiVersion: 1, platform: 'test' });
    const config = defineConfig({ targets: [{ name: 'local', engine }] });
    expect(createTest(config)).toBe(baseTest);
  });

  it.each([1, 2])(
    'runs tests when fixtures/test.ts imports e2e.config.ts using secrets.get() (workers=%i)',
    async (workers) => {
      linkPackages('e2e', 'core');
      write({
        'package.json': JSON.stringify({ type: 'module' }),
        'e2e.config.ts': `import { defineConfig, secrets } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  credentials: {
    admin: { username: 'admin', password: 'admin-password' },
  },
  secrets: {
    basicAuthPassword: 'super-secret-password',
  },
  targets: [{
    name: 'local',
    engine: defineEngine({
      name: 'local',
      version: '1.0.0',
      spiVersion: 1,
      platform: 'test',
      secrets: [secrets.get('basicAuthPassword')],
    }),
  }],
});
`,
        'fixtures/test.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config);
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
`,
        'tests/a.e2e.ts': `import { expect } from 'e2e';
import { test } from '../fixtures/test.js';

test('runs a', () => {
  expect(1).toBe(1);
});
`,
        'tests/b.e2e.ts': `import { expect } from 'e2e';
import { test } from '../fixtures/test.js';

test('runs b', () => {
  expect(2).toBe(2);
});
`,
      });

      const { stdout } = await execFileAsync(process.execPath, [CLI, 'run', '--workers', String(workers), '--no-cache'], { cwd: dir });
      expect(stdout).toContain('2 passed');
    },
  );

  it('runs under --config <other> when fixtures/test.ts imports e2e.config.ts with different secrets', async () => {
    linkPackages('e2e', 'core');
    write({
      'package.json': JSON.stringify({ type: 'module' }),
      'e2e.config.ts': `import { defineConfig, secrets } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  secrets: { onlyInDefault: 'secret-value' },
  targets: [{
    name: 'default',
    engine: defineEngine({
      name: 'default',
      version: '1.0.0',
      spiVersion: 1,
      platform: 'test',
      secrets: [secrets.get('onlyInDefault')],
    }),
  }],
});
`,
      'e2e.other.config.ts': `import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  targets: [{
    name: 'other',
    engine: defineEngine({ name: 'other', version: '1.0.0', spiVersion: 1, platform: 'other-test' }),
  }],
});
`,
      'fixtures/test.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config);
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
`,
      'tests/example.e2e.ts': `import { expect } from 'e2e';
import { test } from '../fixtures/test.js';

test('runs under alternate config', ({ platform }) => {
  expect(platform).toBe('other-test');
});
`,
    });

    const { stdout } = await execFileAsync(
      process.execPath,
      [CLI, 'run', '--config', 'e2e.other.config.ts', '--workers', '1', '--no-cache'],
      { cwd: dir },
    );
    expect(stdout).toContain('1 passed');
  });

  it.skipIf(!hasBun)('runs under --config <other> on Bun when fixtures/test.ts imports e2e.config.ts with different secrets', async () => {
    linkPackages('e2e', 'core');
    write({
      'package.json': JSON.stringify({ type: 'module' }),
      'e2e.config.ts': `import { defineConfig, secrets } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  secrets: { onlyInDefault: 'secret-value' },
  targets: [{
    name: 'default',
    engine: defineEngine({
      name: 'default',
      version: '1.0.0',
      spiVersion: 1,
      platform: 'test',
      secrets: [secrets.get('onlyInDefault')],
    }),
  }],
});
`,
      'e2e.other.config.ts': `import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  targets: [{
    name: 'other',
    engine: defineEngine({ name: 'other', version: '1.0.0', spiVersion: 1, platform: 'other-test' }),
  }],
});
`,
      'fixtures/test.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config);
`,
      'tests/example.e2e.ts': `import { expect } from 'e2e';
import { test } from '../fixtures/test.js';

test('runs under alternate config on Bun', ({ platform }) => {
  expect(platform).toBe('other-test');
});
`,
    });

    const { stdout } = await execFileAsync(
      'bun',
      [CLI, 'run', '--config', 'e2e.other.config.ts', '--workers', '1', '--no-cache'],
      { cwd: dir },
    );
    expect(stdout).toContain('1 passed');
  });

  it('collects tests across fresh-graph config reloads', async () => {
    linkPackages('e2e', 'core');
    const makeConfig = (name: string) => `import { defineConfig, secrets } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  secrets: { graphToken: 'secret' },
  targets: [{
    name: ${JSON.stringify(name)},
    engine: defineEngine({
      name: ${JSON.stringify(name)},
      version: '1.0.0',
      spiVersion: 1,
      platform: 'test',
      secrets: [secrets.get('graphToken')],
    }),
  }],
});
`;
    write({
      'package.json': JSON.stringify({ type: 'module' }),
      'e2e.config.ts': makeConfig('first'),
      'fixtures/test.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const targetName = config.targets[0]!.name;
export const test = createTest(config);
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
`,
      'tests/example.e2e.ts': `import { targetName, test } from '../fixtures/test.js';

test(\`collects \${targetName}\`, () => {});
`,
    });

    const configPath = path.join(dir, 'e2e.config.ts');
    const raw1 = await loadConfigModule(configPath, { graph: 'watch-test-1' });
    const resolved1 = resolveConfig(raw1, { projectRoot: dir, configPath, env: {} });
    setSecretRegistry(resolved1);
    const collected1 = await collect(resolved1, [], 'watch-test-1');
    expect(collected1.tests.map((entry) => entry.title)).toEqual(['collects first']);

    write({ 'e2e.config.ts': makeConfig('second') });
    const raw2 = await loadConfigModule(configPath, { graph: 'watch-test-2' });
    const resolved2 = resolveConfig(raw2, { projectRoot: dir, configPath, env: {} });
    setSecretRegistry(resolved2);
    const collected2 = await collect(resolved2, [], 'watch-test-2');
    expect(resolved2.targets[0]!.name).toBe('second');
    expect(collected2.tests.map((entry) => entry.title)).toEqual(['collects second']);
  });

  it.each([
    { name: 'bundler', module: 'ESNext', moduleResolution: 'bundler' },
    { name: 'nodenext', module: 'NodeNext', moduleResolution: 'NodeNext' },
  ])('type-checks a scaffolded multi-engine project under moduleResolution=$name', async ({ module, moduleResolution }) => {
    await execFileAsync(
      process.execPath,
      [CLI, 'init', '--yes', '--engine', 'web,mobile', '--gateway', 'none', '--skills', 'none', '--mcp', 'none', '--no-install'],
      { cwd: dir },
    );
    linkPackages('e2e', 'core', 'web', 'mobile');
    linkModules('@types');
    write({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2023',
          module,
          moduleResolution,
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['e2e.config.ts', 'fixtures/**/*.ts', 'tests/**/*.ts'],
      }),
      'tests/cross-engine.e2e.ts': `import { expect } from 'e2e';
import { test } from '../fixtures/test.js';

test('narrows fixtures across engines', async ({ app, browser, device }) => {
  await app.open();
  if (browser) {
    await expect(browser.locator('body')).toBeVisible();
  }
  if (device) {
    await expect(device.locator('role=navigation-bar')).toBeVisible();
  }
});
`,
    });

    await execFileAsync(TSC, ['--noEmit', '--project', path.join(dir, 'tsconfig.json')], { cwd: dir });
  });
});
