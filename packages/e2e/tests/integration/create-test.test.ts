/**
 * `createTest(config)` runtime behavior, single-evaluation config reuse,
 * mismatched `--config` rejection (including shallow-cloned configs from
 * `e2e mcp` and symlinked project roots), fresh-graph reload, and
 * `tsc --noEmit` verification of generated multi-engine scaffolds.
 */

import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTest, defineConfig } from '../../src/index.ts';
import { defineEngine } from '../../src/engine/index.ts';
import { linkPackageModules, linkWorkspacePackages } from '../helpers/link-workspace.ts';

const execFileAsync = promisify(execFile);
const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI = path.join(PACKAGE_ROOT, 'dist', 'cli', 'bin.js');
const TSC_BIN = path.join(PACKAGE_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

const loaderModule = '../../dist/config/load.js';
const { loadConfigModule } = (await import(loaderModule)) as typeof import('../../src/config/load.ts');
const resolveModule = '../../dist/config/resolve-run.js';
const { resolveConfig } = (await import(resolveModule)) as typeof import('../../src/config/resolve-run.ts');
const mcpConfigModule = '../../dist/mcp/config.js';
const { loadProjectConfig } = (await import(mcpConfigModule)) as typeof import('../../src/mcp/config.ts');
const collectModule = '../../dist/collect/collect.js';
const { collect } = (await import(collectModule)) as typeof import('../../src/collect/collect.ts');
const secretsModule = '@e2e-dev/core/lib/secrets';
const { setSecretRegistry } = (await import(secretsModule)) as typeof import('@e2e-dev/core/lib/secrets');

let dir: string;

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
  it('returns a test API tied to the config with chaining helpers', () => {
    const engine = defineEngine({ name: 'local', version: '1.0.0', spiVersion: 1, platform: 'test' });
    const config = defineConfig({ targets: [{ name: 'local', engine }] });
    const created = createTest(config);
    expect(typeof created).toBe('function');
    expect(typeof created.describe).toBe('function');
    expect(typeof created.beforeEach).toBe('function');
    expect(typeof created.extend).toBe('function');
    expect(typeof created.extend({ label: async ({}, use) => { await use('ok'); } })).toBe('function');
  });

  it.each([1, 2])(
    'evaluates e2e.config.ts once per process when tests/fixtures.ts imports it (workers=%i)',
    async (workers) => {
      linkWorkspacePackages(dir, 'e2e', 'core');
      const countFile = path.join(dir, 'eval-log.txt');
      write({
        'package.json': JSON.stringify({ type: 'module' }),
        'e2e.config.ts': `import { appendFileSync } from 'node:fs';
import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

appendFileSync(${JSON.stringify(countFile)}, \`\${process.pid}\\n\`);

export default defineConfig({
  targets: [{
    name: 'local',
    engine: defineEngine({ name: 'local', version: '1.0.0', spiVersion: 1, platform: 'test' }),
  }],
});
`,
        'tests/fixtures.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config);
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
`,
        'tests/a.e2e.ts': `import { expect } from 'e2e';
import { test } from './fixtures.js';

test('runs a', () => {
  expect(1).toBe(1);
});
`,
        'tests/b.e2e.ts': `import { expect } from 'e2e';
import { test } from './fixtures.js';

test('runs b', () => {
  expect(2).toBe(2);
});
`,
      });

      const { stdout } = await execFileAsync(process.execPath, [CLI, 'run', '--workers', String(workers), '--no-cache'], { cwd: dir });
      expect(stdout).toContain('2 passed');

      // Each process (runner, plus each worker) evaluates e2e.config.ts at most once.
      const pids = readFileSync(countFile, 'utf8').trim().split('\n');
      expect(pids.length).toBeGreaterThanOrEqual(1);
      expect(new Set(pids).size).toBe(pids.length);
    },
  );

  it('rejects collecting a createTest() fixture under a different --config, naming both files', async () => {
    linkWorkspacePackages(dir, 'e2e', 'core');
    write({
      'package.json': JSON.stringify({ type: 'module' }),
      'e2e.config.ts': `import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  targets: [{
    name: 'default',
    engine: defineEngine({ name: 'default', version: '1.0.0', spiVersion: 1, platform: 'test' }),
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
      'tests/fixtures.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config);
`,
      'tests/example.e2e.ts': `import { expect } from 'e2e';
import { test } from './fixtures.js';

test('runs under alternate config', () => {
  expect(true).toBe(true);
});
`,
    });

    await expect(
      execFileAsync(process.execPath, [CLI, 'run', '--config', 'e2e.other.config.ts', '--workers', '1', '--no-cache'], { cwd: dir }),
    ).rejects.toMatchObject({
      code: 2,
      stdout: expect.stringMatching(/createTest\(config\) in tests\/fixtures\.ts received e2e\.config\.ts, but this run loaded e2e\.other\.config\.ts/),
    });
  });

  it('enforces the createTest mismatch guard on shallow-cloned configs from mcp loadProjectConfig and formats relative paths under a symlinked projectRoot', async () => {
    linkWorkspacePackages(dir, 'e2e', 'core');
    write({
      'package.json': JSON.stringify({ type: 'module' }),
      'e2e.config.ts': `import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  targets: [{
    name: 'default',
    engine: defineEngine({ name: 'default', version: '1.0.0', spiVersion: 1, platform: 'test' }),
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
      'tests/fixtures.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config);
`,
      'tests/example.e2e.ts': `import { test } from './fixtures.js';

test('runs under mcp config', () => {});
`,
    });

    // Simulate a symlinked project root (like /var -> /private/var on macOS).
    const linkParent = mkdtempSync(path.join(os.tmpdir(), 'e2e-create-test-link-'));
    const linkDir = path.join(linkParent, 'project');
    try {
      symlinkSync(dir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      const otherConfigPath = path.join(linkDir, 'e2e.other.config.ts');
      const loaded = await loadProjectConfig(otherConfigPath, {}, 'mcp-mismatch-1');
      setSecretRegistry(loaded);
      await expect(collect(loaded, [], 'mcp-mismatch-1')).rejects.toThrow(
        /createTest\(config\) in tests\/fixtures\.ts received e2e\.config\.ts, but this run loaded e2e\.other\.config\.ts/,
      );
    } finally {
      rmSync(linkParent, { recursive: true, force: true });
    }
  });

  it('collects tests across fresh-graph config reloads with updated config values', async () => {
    linkWorkspacePackages(dir, 'e2e', 'core');
    const makeConfig = (name: string) => `import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  targets: [{
    name: ${JSON.stringify(name)},
    engine: defineEngine({ name: ${JSON.stringify(name)}, version: '1.0.0', spiVersion: 1, platform: 'test' }),
  }],
});
`;
    write({
      'package.json': JSON.stringify({ type: 'module' }),
      'e2e.config.ts': makeConfig('first'),
      'tests/fixtures.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const targetName = config.targets[0]!.name;
export const test = createTest(config);
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
`,
      'tests/example.e2e.ts': `import { targetName, test } from './fixtures.js';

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

  it('re-checks the active config across repeated in-process collections when tests/fixtures.ts is cached', async () => {
    linkWorkspacePackages(dir, 'e2e', 'core');
    const makeConfig = (name: string) => `import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  targets: [{
    name: ${JSON.stringify(name)},
    engine: defineEngine({ name: ${JSON.stringify(name)}, version: '1.0.0', spiVersion: 1, platform: 'test' }),
  }],
});
`;
    write({
      'package.json': JSON.stringify({ type: 'module' }),
      'e2e.config.ts': makeConfig('primary'),
      'e2e.other.config.ts': makeConfig('other'),
      'tests/fixtures.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config).extend({
  label: async ({}, use) => {
    await use('cached');
  },
});
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
`,
      'tests/example.e2e.ts': `import { test } from './fixtures.js';

test('collects from cached fixture', async ({ label }) => {
  void label;
});
`,
    });

    const primaryPath = path.join(dir, 'e2e.config.ts');
    const otherPath = path.join(dir, 'e2e.other.config.ts');

    const raw1 = await loadConfigModule(primaryPath);
    const resolved1 = resolveConfig(raw1, { projectRoot: dir, configPath: primaryPath, env: {} });
    setSecretRegistry(resolved1);
    const collected1 = await collect(resolved1, []);
    expect(collected1.tests.map((entry) => entry.title)).toEqual(['collects from cached fixture']);

    // Re-collecting the same config file in-process (without a fresh graph) succeeds.
    const raw1Again = await loadConfigModule(primaryPath);
    const resolved1Again = resolveConfig(raw1Again, { projectRoot: dir, configPath: primaryPath, env: {} });
    setSecretRegistry(resolved1Again);
    const collected1Again = await collect(resolved1Again, []);
    expect(collected1Again.tests.map((entry) => entry.title)).toEqual(['collects from cached fixture']);

    // Collecting under a different config file in the same process rejects the cached fixture.
    const rawOther = await loadConfigModule(otherPath);
    const resolvedOther = resolveConfig(rawOther, { projectRoot: dir, configPath: otherPath, env: {} });
    setSecretRegistry(resolvedOther);
    await expect(collect(resolvedOther, [])).rejects.toThrow(
      /createTest\(config\) in tests\/fixtures\.ts received e2e\.config\.ts, but this run loaded e2e\.other\.config\.ts/,
    );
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
    linkWorkspacePackages(dir, 'e2e', 'core', 'web', 'mobile');
    linkPackageModules(dir, '@types');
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
        include: ['e2e.config.ts', 'tests/**/*.ts'],
      }),
      'tests/cross-engine.e2e.ts': `import { expect } from 'e2e';
import { test } from './fixtures.js';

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

    await execFileAsync(process.execPath, [TSC_BIN, '--noEmit', '--project', path.join(dir, 'tsconfig.json')], { cwd: dir });
  });
});
