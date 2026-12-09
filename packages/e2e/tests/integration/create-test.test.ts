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
const runnerModule = '../../dist/runner.js';
const { list } = (await import(runnerModule)) as typeof import('../../src/runner.ts');
const exploreModule = '../../dist/explore/index.js';
const { explore } = (await import(exploreModule)) as typeof import('../../src/explore/index.ts');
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
    'evaluates e2e.config.ts once per process when tests/e2e.ts imports it (workers=%i)',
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
        'tests/e2e.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config);
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
`,
        'tests/a.e2e.ts': `import { expect } from 'e2e';
import { test } from './e2e.js';

test('runs a', () => {
  expect(1).toBe(1);
});
`,
        'tests/b.e2e.ts': `import { expect } from 'e2e';
import { test } from './e2e.js';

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

  it('evaluates tests/e2e.ts once per process, preserves instanceof, worker fixtures, and module state across files', async () => {
    linkWorkspacePackages(dir, 'e2e', 'core');
    const evalLog = path.join(dir, 'fixture-evals.txt');
    const workerSetupLog = path.join(dir, 'worker-setups.txt');
    const callLog = path.join(dir, 'calls.txt');
    write({
      'package.json': JSON.stringify({ type: 'module' }),
      'e2e.config.ts': `import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  targets: [{
    name: 'local',
    engine: defineEngine({ name: 'local', version: '1.0.0', spiVersion: 1, platform: 'test' }),
  }],
});
`,
      'tests/e2e.ts': `import { appendFileSync } from 'node:fs';
import { createTest } from 'e2e';
import config from '../e2e.config.js';

await Promise.resolve();
appendFileSync(${JSON.stringify(evalLog)}, \`\${process.pid}\\n\`);

export class Client {
  readonly kind = 'shared';
}

let counter = 0;
export function nextCounter(): number {
  counter += 1;
  return counter;
}

export const test = createTest(config).extend({
  client: [
    async ({}, use) => {
      appendFileSync(${JSON.stringify(workerSetupLog)}, \`\${process.pid}\\n\`);
      await use(new Client());
    },
    { scope: 'worker' },
  ],
});
`,
      'tests/helper.ts': `import { appendFileSync } from 'node:fs';
import { Client, nextCounter, test } from './e2e.js';

export function defineSharedTest(name: string): void {
  test(name, async ({ client }) => {
    if (!(client instanceof Client)) throw new Error('instanceof Client failed');
    appendFileSync(${JSON.stringify(callLog)}, \`\${nextCounter()}\\n\`);
  });
}
`,
      'tests/a.e2e.ts': `import { defineSharedTest } from './helper.js';
defineSharedTest('file a');
`,
      'tests/b.e2e.ts': `import { defineSharedTest } from './helper.js';
defineSharedTest('file b');
`,
      'tests/c.e2e.ts': `import { defineSharedTest } from './helper.js';
defineSharedTest('file c');
`,
    });

    const { stdout } = await execFileAsync(process.execPath, [CLI, 'run', '--workers', '1', '--no-cache'], { cwd: dir });
    expect(stdout).toContain('3 passed');

    // tests/e2e.ts evaluates at most once per process (never once per test file).
    const evalPids = readFileSync(evalLog, 'utf8').trim().split('\n');
    expect(evalPids.length).toBeGreaterThanOrEqual(1);
    expect(new Set(evalPids).size).toBe(evalPids.length);

    // Worker fixture sets up once across all 3 test files even with top-level await.
    const setupPids = readFileSync(workerSetupLog, 'utf8').trim().split('\n');
    expect(setupPids).toHaveLength(1);

    // Module state persists across all 3 files in the worker.
    const calls = readFileSync(callLog, 'utf8').trim().split('\n');
    expect(calls).toEqual(['1', '2', '3']);
  });

  it('rejects collecting a createTest() fixture under a different --config, naming the active config', async () => {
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
      'tests/e2e.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config);
`,
      'tests/example.e2e.ts': `import { expect } from 'e2e';
import { test } from './e2e.js';

test('runs under alternate config', () => {
  expect(true).toBe(true);
});
`,
    });

    await expect(
      execFileAsync(process.execPath, [CLI, 'run', '--config', 'e2e.other.config.ts', '--workers', '1', '--no-cache'], { cwd: dir }),
    ).rejects.toMatchObject({
      code: 2,
      stdout: expect.stringMatching(
        /a fixture created with createTest\(config\) does not match e2e\.other\.config\.ts; run with the config file it imports, or keep variants in one config/,
      ),
    });
  });

  it('enforces the createTest mismatch guard on mcp loadProjectConfig, symlinked projectRoot, and ..-prefixed directories', async () => {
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
      '..config/e2e.other.config.ts': `import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  targets: [{
    name: 'other',
    engine: defineEngine({ name: 'other', version: '1.0.0', spiVersion: 1, platform: 'other-test' }),
  }],
});
`,
      'tests/e2e.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config);
`,
      'tests/example.e2e.ts': `import { test } from './e2e.js';

test('runs under mcp config', () => {});
`,
    });

    // Simulate a symlinked project root (like /var -> /private/var on macOS) and a ..-prefixed folder inside it.
    const linkParent = mkdtempSync(path.join(os.tmpdir(), 'e2e-create-test-link-'));
    const linkDir = path.join(linkParent, 'project');
    try {
      symlinkSync(dir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      const otherConfigPath = path.join(linkDir, '..config', 'e2e.other.config.ts');
      const loaded = await loadProjectConfig(otherConfigPath, {}, 'mcp-mismatch-1');
      // Use the project root (not ..config) so displayPath formats `..config/e2e.other.config.ts` as relative.
      const withProjectRoot = { ...loaded, projectRoot: linkDir };
      setSecretRegistry(withProjectRoot);
      await expect(collect(withProjectRoot, [], 'mcp-mismatch-1')).rejects.toThrow(
        /a fixture created with createTest\(config\) does not match \.\.config\/e2e\.other\.config\.ts; run with the config file it imports, or keep variants in one config/,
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
      'tests/e2e.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const targetName = config.targets[0]!.name;
export const test = createTest(config);
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
`,
      'tests/example.e2e.ts': `import { targetName, test } from './e2e.js';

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

  it('recovers after a mismatch in the same process and allows inline config objects without configPath', async () => {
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
    const evalLog = path.join(dir, 'recovery-evals.txt');
    write({
      'package.json': JSON.stringify({ type: 'module' }),
      'e2e.config.ts': makeConfig('primary'),
      'e2e.other.config.ts': makeConfig('other'),
      'tests/e2e.ts': `import { appendFileSync } from 'node:fs';
import { createTest } from 'e2e';
import config from '../e2e.config.js';

appendFileSync(${JSON.stringify(evalLog)}, 'eval\\n');

export const test = createTest(config).extend({
  label: async ({}, use) => {
    await use('cached');
  },
});
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
`,
      'tests/a.e2e.ts': `import { test } from './e2e.js';

test('collects a from fixture', async ({ label }) => {
  void label;
});
`,
      'tests/b.e2e.ts': `import { test } from './e2e.js';

test('collects b from fixture', async ({ label }) => {
  void label;
});
`,
    });

    const primaryPath = path.join(dir, 'e2e.config.ts');
    const otherPath = path.join(dir, 'e2e.other.config.ts');

    // A mismatch first does not poison Node's module cache for later collections.
    await expect(list({ cwd: dir, config: otherPath })).rejects.toThrow(
      /a fixture created with createTest\(config\) does not match e2e\.other\.config\.ts; run with the config file it imports, or keep variants in one config/,
    );
    expect(readFileSync(evalLog, 'utf8').trim().split('\n')).toHaveLength(1);

    // Matching collection re-evaluates tests/e2e.ts once for both files right after the mismatch.
    const listed1 = await list({ cwd: dir, config: primaryPath });
    expect(listed1.pairs.map((entry) => entry.title)).toEqual(['collects a from fixture', 'collects b from fixture']);
    expect(readFileSync(evalLog, 'utf8').trim().split('\n')).toHaveLength(2);

    // Re-collecting the same config file in-process re-evaluates once for both files.
    const listed2 = await list({ cwd: dir, config: primaryPath });
    expect(listed2.pairs.map((entry) => entry.title)).toEqual(['collects a from fixture', 'collects b from fixture']);
    expect(readFileSync(evalLog, 'utf8').trim().split('\n')).toHaveLength(3);

    // A subsequent mismatch names the expected config file and still throws COLLECTION_ERROR.
    await expect(list({ cwd: dir, config: otherPath })).rejects.toThrow(
      /a fixture created with createTest\(config\) uses e2e\.config\.ts, but this run loaded e2e\.other\.config\.ts; run with e2e\.config\.ts or keep variants in one config/,
    );

    // An inline config object without a configPath skips the file-based mismatch check.
    const rawPrimary = await loadConfigModule(primaryPath);
    const listedInline = await list({ cwd: dir, config: { ...rawPrimary, workers: 1 } });
    expect(listedInline.pairs.map((entry) => entry.title)).toEqual(['collects a from fixture', 'collects b from fixture']);
  });

  it('keeps INVALID_CONFIG when a JS config calls defineConfig() with no argument', async () => {
    linkWorkspacePackages(dir, 'e2e', 'core');
    write({
      'package.json': JSON.stringify({ type: 'module' }),
      'e2e.config.mjs': `import { defineConfig } from 'e2e';
export default defineConfig();
`,
    });

    await expect(loadConfigModule(path.join(dir, 'e2e.config.mjs'))).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: expect.stringContaining('has no default export'),
    });
  });

  it('passes configPath through explore --session so setup tests using createTest() pass on the active config and reject a mismatch', async () => {
    linkWorkspacePackages(dir, 'e2e', 'core');
    const makeConfig = (name: string) => `import { defineConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

export default defineConfig({
  agents: {
    default: {
      executor: {
        name: 'stub',
        async runStep() {
          return { status: 'completed', steps: [] };
        },
        async answer() {
          return { text: '{}' };
        },
        extend() {
          return this;
        },
      },
    },
  },
  targets: [{
    name: ${JSON.stringify(name)},
    engine: defineEngine({
      name: ${JSON.stringify(name)},
      version: '1.0.0',
      spiVersion: 1,
      platform: 'test',
    }),
  }],
});
`;
    write({
      'package.json': JSON.stringify({ type: 'module' }),
      'e2e.config.ts': makeConfig('primary'),
      'e2e.other.config.ts': makeConfig('other'),
      'tests/e2e.ts': `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config);
`,
      'tests/auth.setup.e2e.ts': `import { test } from './e2e.js';

test.setup('sign in', { sessions: ['auth'] }, async ({ session }) => {
  await session.save('auth');
});
`,
    });

    const ok = await explore({
      cwd: dir,
      configPath: path.join(dir, 'e2e.config.ts'),
      goal: 'Explore the app',
      session: 'auth',
      maxSteps: 1,
      quiet: true,
    });
    const okMessages = ok.report.run.errors.map((err) => err.message).join('\n');
    expect(okMessages).toContain('setup::tests/auth.setup.e2e.ts::sign%20in');
    expect(okMessages).not.toContain('createTest(config)');

    const mismatched = await explore({
      cwd: dir,
      configPath: path.join(dir, 'e2e.other.config.ts'),
      goal: 'Explore the app',
      session: 'auth',
      maxSteps: 1,
      quiet: true,
    });
    expect(mismatched.exitCode).toBe(2);
    expect(mismatched.report.run.errors.map((err) => err.message).join('\n')).toMatch(
      /a fixture created with createTest\(config\) uses e2e\.config\.ts, but this run loaded e2e\.other\.config\.ts; run with e2e\.config\.ts or keep variants in one config/,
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
import { test } from './e2e.js';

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
