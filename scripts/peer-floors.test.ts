import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { parseChangesetFile } from '@changesets/parse';
import { peerFloors } from './peer-floors.ts';

const engine = '@e2e-dev/fixture';
const core = '@e2e-dev/core';
const tags = ['e2e@0.21.3', 'e2e@0.22.0', 'e2e@0.22.1-nightly-1', 'e2e@0.23.0', 'e2e@0.23.1', 'e2e@0.24.0', `${core}@0.24.0`, `${engine}@0.9.9`, `${engine}@0.10.0`];
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'peer-floors-'));
  mkdirSync(join(dir, 'engine/src'), { recursive: true });
  mkdirSync(join(dir, 'runner'));
});
afterEach(() => rmSync(dir, { force: true, recursive: true }));

/** A pending release for a single package. */
function bump(name = engine, type = 'patch', summary = 'Fix a bug.') {
  return parseChangesetFile(`---\n'${name}': ${type}\n---\n\n${summary}\n`);
}

const breaking = bump(engine, 'minor', '**Breaking:** Require a newer runner.');

/** The last engine release used 0.22.0. Older runners lack stepTimeout and 0.24.0 forwards core. */
function check(floor: string, changesets = [bump()], { peer = 'e2e', before = '0.22.0', version = '0.10.0', runner = '0.24.0', releases = tags, shallow = false } = {}) {
  const packages = [
    { path: join(dir, 'runner/package.json'), manifest: { name: 'e2e', version: runner } },
    { path: join(dir, 'core/package.json'), manifest: { name: core, version: runner } },
    { path: join(dir, 'engine/package.json'), manifest: { name: engine, version, peerDependencies: { [peer]: `>=${floor} <1` } } },
  ];
  return peerFloors(packages, changesets, [['e2e', core]], (command, arg) => {
    if (command === 'rev-parse') return `${shallow}\n`;
    if (command === 'tag') return releases.join('\n');
    if (arg === undefined) return undefined;
    if (arg.startsWith(`${engine}@0.10.0:`)) return JSON.stringify({ peerDependencies: { [peer]: `>=${before} <1` } });
    if (arg === 'e2e@0.24.0:packages/e2e/src/engine/index.ts') return "export * from '@e2e-dev/core/engine';";
    if (arg.endsWith('packages/core/src/engine/index.ts')) return 'export function fromCore() {}';
    if (arg.startsWith('e2e@0.23.')) return "export { timeout as stepTimeout } from './time.ts';";
    if (arg.startsWith('e2e@0.22.')) return "export { type stepTimeout, TestError } from './time.ts';";
    throw new Error(`Unexpected revision: ${arg}`);
  });
}

describe('sibling peer floors', () => {
  it('requires a breaking minor for the dependent, including when it has no changeset', () => {
    for (const changes of [[], [bump()], [bump(engine, 'minor', '**Release:** Next release.')], [bump(engine, 'patch', '**Breaking:** Change.')]]) {
      assert.match(check('0.23.0', changes).problems.join(), /fixture.*drops a supported minor.*\*\*Breaking:\*\*/);
    }
    assert.deepEqual(check('0.23.0', [bump(), breaking]).problems, []);
  });

  it('allows a patch within the same minor or a correction that excludes no published version', () => {
    assert.deepEqual(check('0.23.1', [bump()], { before: '0.23.0' }).problems, []);
    assert.deepEqual(check('0.23.0', [bump()], { before: '0.22.1' }).problems, []);
    assert.match(check('0.24.0', [bump()], { before: '0.22.1' }).problems.join(), /drops a supported minor/);
  });

  it('rejects never-published versions, nightly-only releases and unscheduled patches', () => {
    for (const floor of ['0.21.4', '0.22.1', '0.24.1']) {
      assert.match(check(floor, [breaking]).problems.join(), /never released/);
    }
  });

  it('uses the largest pending bump across the fixed group for either peer', () => {
    const changes = [breaking, bump('e2e'), bump(core, 'minor', '**Breaking:** Change core.')];
    for (const peer of ['e2e', core]) {
      assert.deepEqual(check('0.25.0', changes, { peer }).problems, []);
      assert.match(check('0.24.1', changes, { peer }).problems.join(), /never released.*0\.25\.0/);
    }
    assert.match(check('0.25.0', changes.slice(1), { peer: core, before: '0.24.0' }).problems.join(), /drops a supported minor/);
  });

  it('includes patches caused by exact workspace dependencies and their fixed groups', () => {
    const packages = [
      { name: 'dom', version: '0.1.0' },
      { name: 'web', version: '0.17.2', dependencies: { dom: 'workspace:*' } },
      { name: 'native', version: '0.2.0', optionalDependencies: { web: 'workspace:*' } },
      { name: 'desktop', version: '0.2.0' },
      { name: 'provider', version: '0.1.0', peerDependencies: { web: '>=0.17.3 <1', desktop: '>=0.2.1 <1' } },
    ].map((manifest) => ({ path: join(dir, manifest.name, 'package.json'), manifest }));
    const checkPlan = (changes: ReturnType<typeof bump>[]) =>
      peerFloors(packages, changes, [['native', 'desktop']], () => '').problems;
    assert.equal(checkPlan([]).length, 2);
    assert.deepEqual(checkPlan([bump('dom')]), []);
    assert.match(checkPlan([bump('dom'), bump('web', 'minor', '**Breaking:** Change web.')]).join(), /web@0.17.3.*0.18.0/);
  });

  it('includes a dependent patch when a major release exceeds its current peer range', () => {
    const packages = [
      { name: 'runner', version: '0.24.0' },
      { name: 'web', version: '0.17.2', peerDependencies: { runner: '>=0.23.0 <1' } },
      { name: 'provider', version: '0.1.0', peerDependencies: { web: '>=0.17.3 <1' } },
    ].map((manifest) => ({ path: join(dir, manifest.name, 'package.json'), manifest }));
    const git = () => 'runner@0.23.0\nrunner@0.24.0';
    const plan = (type: string) =>
      peerFloors(packages, [bump('runner', type, '**Release:** Next runner.')], [], git).problems;
    assert.match(plan('minor').join(), /web@0\.17\.3.*never released/);
    assert.deepEqual(plan('major'), []);
  });

  it('checks the generated release after changeset version consumes the pending files', () => {
    writeFileSync(join(dir, 'runner/CHANGELOG.md'), '## 0.25.0\n');
    writeFileSync(join(dir, 'engine/CHANGELOG.md'), '## 0.11.0\n\n### Minor Changes\n\n- **Breaking:** New runner.\n');
    assert.deepEqual(check('0.25.0', [], { runner: '0.25.0', version: '0.11.0' }).problems, []);
    assert.match(check('0.25.0', [], { runner: '0.25.0', version: '0.10.1' }).problems.join(), /drops a supported minor/);
  });

  it('preserves the required breaking minor when a 1.0 launch wins the batch', () => {
    const launch = bump(engine, 'major', '**Release:** Launch 1.0.');
    assert.deepEqual(check('0.23.0', [launch, breaking]).problems, []);
    assert.match(check('0.23.0', [launch]).problems.join(), /drops a supported minor/);

    const file = join(dir, 'engine/CHANGELOG.md');
    const major = '## 1.0.0\n\n### Major Changes\n\n- **Release:** Launch 1.0.\n';
    writeFileSync(file, major);
    assert.match(check('0.23.0', [], { version: '1.0.0' }).problems.join(), /drops a supported minor/);
    const combined = `${major}\n### Minor Changes\n\n- **Breaking:** Require a newer runner.\n`;
    writeFileSync(file, combined);
    assert.deepEqual(check('0.23.0', [], { version: '1.0.0' }).problems, []);
    writeFileSync(file, `## 1.0.1\n\n### Patch Changes\n\n- Fix.\n\n${combined}`);
    assert.deepEqual(check('0.23.0', [], { version: '1.0.1' }).problems, []);
  });

  it('accepts the version awaiting a tag and the next pending patch independently', () => {
    writeFileSync(join(dir, 'runner/CHANGELOG.md'), '## 0.25.0\n');
    writeFileSync(join(dir, 'engine/CHANGELOG.md'), '## 0.11.0\n\n### Minor Changes\n\n- **Breaking:** New runner.\n');
    const versions = { runner: '0.25.0', version: '0.11.0' };
    const pending = check('0.25.0', [bump('e2e')], versions);
    assert.deepEqual(pending.problems, []);
    assert.match(pending.notes.join(), /publish e2e@0.25.0.*0.25.1/);
    assert.deepEqual(check('0.25.1', [bump('e2e')], versions).problems, []);
    assert.match(check('0.25.1', [bump()], versions).problems.join(), /never released/);
  });

  it('checks local exports before the version commit and pins them to that commit afterwards', () => {
    // Keep the fixture independent of the caller's Git index, hooks and signing settings.
    const env = { PATH: process.env.PATH, HOME: dir, SystemRoot: process.env.SystemRoot };
    const git = (...args: string[]) => execFileSync('git', [
      '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args,
    ], { cwd: dir, encoding: 'utf8', env });
    const runner = join(dir, 'packages/e2e');
    const manifest = join(runner, 'package.json');
    const entry = join(runner, 'src/engine/index.ts');
    mkdirSync(join(runner, 'src/engine'), { recursive: true });
    git('init', '-q');
    writeFileSync(manifest, '{"name": "e2e", "version": "0.24.0"}');
    git('add', 'packages');
    git('commit', '-qm', 'test: prepare last release');
    git('tag', 'e2e@0.24.0');

    const packages = [
      { path: manifest, manifest: { name: 'e2e', version: '0.25.0' } },
      { path: join(dir, 'engine/package.json'), manifest: { name: engine, peerDependencies: { e2e: '>=0.25.0 <1' } } },
    ];
    const verify = () => peerFloors(packages, [bump('e2e')], [], git, dir).problems;
    writeFileSync(manifest, '{"name": "e2e", "version": "0.25.0"}');
    writeFileSync(join(runner, 'CHANGELOG.md'), '## 0.25.0\n');
    writeFileSync(join(dir, 'engine/src/run.ts'), "import { current } from 'e2e/engine';");
    writeFileSync(entry, 'export {};');
    assert.match(verify().join(), /imports current.*missing at e2e@0.25.0/);
    writeFileSync(entry, 'export const current = 1;');
    assert.deepEqual(verify(), []);

    git('add', 'packages');
    git('commit', '-qm', 'chore: version packages');
    writeFileSync(entry, 'export const current = 1, later = 2;');
    git('commit', '-qam', 'test: add another export');
    writeFileSync(join(dir, 'engine/src/run.ts'), "import { current, later } from 'e2e/engine';");
    const problems = verify();
    assert.equal(problems.length, 1);
    assert.match(problems.join(), /imports later.*missing at e2e@0.25.0/);
  });

  it('rejects a version skipped after an interrupted publish and names the replacement', () => {
    writeFileSync(join(dir, 'runner/CHANGELOG.md'), '## 0.25.1\n\n## 0.25.0\n');
    writeFileSync(join(dir, 'engine/CHANGELOG.md'), '## 0.11.1\n\n### Patch Changes\n\n- Fix.\n\n## 0.11.0\n\n### Minor Changes\n\n- **Breaking:** New runner.\n');
    const versions = { runner: '0.25.1', version: '0.11.1' };
    assert.match(check('0.25.0', [], versions).problems.join(), /e2e@0.25.0.*0.25.1/);
    assert.deepEqual(check('0.25.1', [], versions).problems, []);
    assert.match(check('0.25.1', [], { ...versions, version: '0.10.1' }).problems.join(), /drops a supported minor/);
  });

  it('still checks existence against changelogs in a checkout without tags', () => {
    writeFileSync(join(dir, 'runner/CHANGELOG.md'), '## 0.22.0\n');
    const result = check('0.22.0', [bump()], { releases: [] });
    assert.deepEqual(result.problems, []);
    assert.match(result.notes.join(), /git fetch --tags/);
    assert.match(check('0.22.1', [bump()], { releases: [] }).problems.join(), /never released/);
  });

  it('does not mistake a published floor for a pending release without full history', () => {
    writeFileSync(join(dir, 'runner/CHANGELOG.md'), '## 0.24.0\n\n## 0.22.0\n');
    for (const shallow of [true, false]) {
      const options = { shallow, releases: shallow ? [`${engine}@0.10.0`] : [] };
      const result = check('0.24.0', [bump('e2e')], options);
      assert.deepEqual(result.problems, []);
      assert.equal(result.notes.length, 1);
      assert.match(result.notes.join(), shallow ? /git fetch --unshallow --tags/ : /git fetch --tags/);
      assert.deepEqual(check('0.22.0', [], options).problems, []);
      assert.match(check('0.22.1', [], options).problems.join(), /never released/);
    }
  });

  it('checks named runtime imports at the floor, ignoring aliases, comments and type-only imports', () => {
    writeFileSync(join(dir, 'engine/src/run.ts'), `
      // import { missing } from 'e2e/engine';
      import type { Engine } from 'e2e/engine';
      import {
        type EngineCall, stepTimeout as timeout,
      } from 'e2e/engine';
    `);
    assert.match(check('0.22.0').problems.join(), /imports stepTimeout from e2e\/engine, missing at e2e@0.22.0/);
    assert.deepEqual(check('0.23.0', [breaking]).problems, []);
  });

  it('rejects runtime namespaces and dynamic imports before their bindings can escape', () => {
    for (const source of [
      "import * as api from 'e2e/engine'; helper(api);",
      "import * as api from 'e2e/engine'; const { stepTimeout } = api;",
      "import * as api from 'e2e/engine'; function unrelated(api) { api.local(); }",
      "const api = await import('e2e/engine'); const copy = { ...api };",
      "const { stepTimeout } = await import('e2e/engine');",
      "import('@e2e-dev/core/engine').then(useEngine);",
      "import(`e2e/engine`).then(useEngine);",
      "export * as api from 'e2e/engine';",
    ]) {
      writeFileSync(join(dir, 'engine/src/run.ts'), source);
      const { problems } = check('0.22.0');
      assert.equal(problems.length, 1, source);
      assert.match(problems.join(), /Use named imports/, source);
    }
  });

  it('ignores type-only and unrelated namespaces and local parameter names', () => {
    writeFileSync(join(dir, 'engine/src/run.ts'), `
      import type * as api from 'e2e/engine';
      import * as other from './other.ts';
      function unrelated(api) { api.local(); }
      const mod = await import('./other.ts');
    `);
    assert.deepEqual(check('0.22.0').problems, []);
  });

  it('follows the runner re-export and checks direct imports from core', () => {
    writeFileSync(join(dir, 'engine/src/run.ts'), "import { fromCore } from 'e2e/engine';");
    assert.deepEqual(check('0.24.0', [breaking]).problems, []);
    writeFileSync(join(dir, 'engine/src/run.ts'), "export { missing as helper } from '@e2e-dev/core/engine';");
    assert.match(check('0.24.0', [breaking], { peer: core }).problems.join(), /missing from @e2e-dev\/core\/engine/);
  });
});
