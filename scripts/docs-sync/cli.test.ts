import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli.ts');
const roots: string[] = [];

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface FixtureRepo {
  work: string;
  releaseSha: string;
  runGit: (...args: string[]) => string;
  commitFile: (relPath: string, content: string, message: string) => string;
}

/** Creates a bare origin and a clone with `main` and `docs-live` pointing at an initial release commit. */
function makeRepo(): FixtureRepo {
  const root = mkdtempSync(join(tmpdir(), 'e2e-docs-sync-'));
  roots.push(root);
  const remote = join(root, 'origin.git');
  const work = join(root, 'work');

  execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
  execFileSync('git', ['init', '-b', 'main', work], { stdio: 'ignore' });

  const runGit = (...args: string[]): string =>
    execFileSync('git', args, {
      cwd: work,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }).trim();

  const commitFile = (relPath: string, content: string, message: string): string => {
    const abs = join(work, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    runGit('add', relPath);
    runGit('commit', '-m', message);
    return runGit('rev-parse', 'HEAD');
  };

  runGit('remote', 'add', 'origin', remote);
  runGit('config', 'core.quotePath', 'true');
  mkdirSync(join(work, '.changeset'), { recursive: true });
  writeFileSync(join(work, '.changeset/README.md'), '# Changesets\n');
  mkdirSync(join(work, 'docs'), { recursive: true });
  writeFileSync(join(work, 'docs/index.mdx'), '# Docs\n');
  mkdirSync(join(work, 'packages/core'), { recursive: true });
  writeFileSync(join(work, 'packages/core/index.ts'), 'export const v = 1;\n');
  runGit('add', '.');
  runGit('commit', '-m', 'chore: version packages');
  const releaseSha = runGit('rev-parse', 'HEAD');

  runGit('push', 'origin', 'main');
  runGit('push', 'origin', 'HEAD:refs/heads/docs-live');
  runGit('fetch', 'origin');

  return { work, releaseSha, runGit, commitFile };
}

/** Runs `cli.ts <command>` inside `cwd` and returns status, logs, and parsed GITHUB_OUTPUT. */
function runCli(
  cwd: string,
  command: 'plan' | 'verify' | 'checkpoint',
  env: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string; output: string } {
  const outputFile = join(mkdtempSync(join(tmpdir(), 'e2e-docs-sync-out-')), 'github_output');
  roots.push(dirname(outputFile));
  writeFileSync(outputFile, '');
  const result = spawnSync(process.execPath, [CLI, command], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_OUTPUT: outputFile,
      ...env,
    },
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    output: readFileSync(outputFile, 'utf8'),
  };
}

describe('docs-sync cli', () => {
  it('plans unpicked docs commits, uses matching checkpoints, and rescans when a release moves docs-live', () => {
    const repo = makeRepo();

    const codeOnlySha = repo.commitFile('packages/core/index.ts', 'export const v = 2;\n', 'feat(core): bump');
    const docsSha1 = repo.commitFile('docs/index.mdx', '# Docs v1\n', 'docs: fix heading');
    const release2Sha = repo.commitFile('packages/core/index.ts', 'export const v = 3;\n', 'chore: version packages 2');
    const docsSha2 = repo.commitFile('docs/guide.mdx', '# Guide\n', 'docs: add guide');
    repo.commitFile('.changeset/bump.md', '---\n"@e2e-dev/core": patch\n---\n\nbump\n', 'chore: add changeset');
    const mainHead = repo.runGit('rev-parse', 'HEAD');
    repo.runGit('push', 'origin', 'main');
    repo.runGit('fetch', 'origin');

    // Switch to `docs-live` and cherry-pick only the first docs commit.
    repo.runGit('checkout', '-B', 'docs-live', 'origin/docs-live');
    repo.runGit('cherry-pick', '-x', docsSha1);
    repo.runGit('push', 'origin', 'docs-live');
    repo.runGit('fetch', 'origin');

    // Without checkpoint: scans merge-base..mainHead, skips docsSha1 (already picked) and codeOnlySha (no docs).
    const fullPlan = runCli(repo.work, 'plan', { TARGET_SHA: mainHead });
    assert.equal(fullPlan.status, 0, fullPlan.stderr);
    assert.match(fullPlan.output, /^has-candidates=true$/m);
    assert.match(fullPlan.output, /^candidate-count=1$/m);
    assert.doesNotMatch(fullPlan.output, new RegExp(docsSha1));
    assert.doesNotMatch(fullPlan.output, new RegExp(codeOnlySha));
    assert.match(fullPlan.output, new RegExp(docsSha2));
    assert.match(fullPlan.output, /\.changeset\/bump\.md/);

    // Write checkpoint against the current docs-live baseline and mainHead.
    const checkpointFile = join(mkdtempSync(join(tmpdir(), 'e2e-docs-sync-cp-')), 'checkpoint.json');
    roots.push(dirname(checkpointFile));
    const cp = runCli(repo.work, 'checkpoint', { TARGET_SHA: mainHead, CHECKPOINT_OUT_FILE: checkpointFile });
    assert.equal(cp.status, 0, cp.stderr);

    // Same baseline + checkpoint at mainHead: nothing new to evaluate.
    const caughtUp = runCli(repo.work, 'plan', { TARGET_SHA: mainHead, CHECKPOINT_FILE: checkpointFile });
    assert.equal(caughtUp.status, 0, caughtUp.stderr);
    assert.match(caughtUp.output, /^has-candidates=false$/m);
    assert.match(caughtUp.output, /^candidate-count=0$/m);

    // A release advances origin/docs-live to release2Sha (an ancestor of mainHead):
    // checkpoint baseline no longer matches, so docsSha2 is re-evaluated.
    repo.runGit('push', '--force', 'origin', `${release2Sha}:refs/heads/docs-live`);
    repo.runGit('fetch', 'origin');
    repo.runGit('checkout', '-B', 'docs-live', 'origin/docs-live');

    const rescanned = runCli(repo.work, 'plan', { TARGET_SHA: mainHead, CHECKPOINT_FILE: checkpointFile });
    assert.equal(rescanned.status, 0, rescanned.stderr);
    assert.match(rescanned.output, /^has-candidates=true$/m);
    assert.match(rescanned.output, /^candidate-count=1$/m);
    assert.match(rescanned.output, new RegExp(docsSha2));
  });

  it('supports single-commit COMMIT_SHA planning and skips commits already on origin/docs-live', () => {
    const repo = makeRepo();
    const docsSha = repo.commitFile('docs/index.mdx', '# Updated\n', 'docs: update');
    repo.runGit('push', 'origin', 'main');
    repo.runGit('fetch', 'origin');
    repo.runGit('checkout', '-B', 'docs-live', 'origin/docs-live');

    const single = runCli(repo.work, 'plan', { COMMIT_SHA: docsSha });
    assert.equal(single.status, 0, single.stderr);
    assert.match(single.output, /^has-candidates=true$/m);
    assert.match(single.output, new RegExp(docsSha));

    const alreadyReleased = runCli(repo.work, 'plan', { COMMIT_SHA: repo.releaseSha });
    assert.equal(alreadyReleased.status, 0, alreadyReleased.stderr);
    assert.match(alreadyReleased.output, /^has-candidates=false$/m);
  });

  it('verifies clean fast-forward docs commits and rejects disallowed paths per commit or dirty trees', () => {
    const repo = makeRepo();
    const goodSha = repo.commitFile('docs/typo.mdx', 'fixed\n', 'docs: fix typo');
    const unicodeSha = repo.commitFile('docs/日本語.mdx', '# 日本語\n', 'docs: add non-ascii page');
    const badSha = repo.commitFile('packages/core/index.ts', 'export const v = 99;\n', 'feat: bad');
    repo.runGit('push', 'origin', 'main');
    repo.runGit('fetch', 'origin');
    repo.runGit('checkout', '-B', 'docs-live', 'origin/docs-live');

    // No commits yet -> has-commits=false.
    const empty = runCli(repo.work, 'verify');
    assert.equal(empty.status, 0, empty.stderr);
    assert.match(empty.output, /^has-commits=false$/m);

    // Allowed docs commits (including non-ASCII paths with default core.quotePath=true) -> pass.
    repo.runGit('cherry-pick', '-x', goodSha);
    repo.runGit('cherry-pick', '-x', unicodeSha);
    const ok = runCli(repo.work, 'verify');
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.output, /^has-commits=true$/m);
    assert.match(ok.output, /^commit-count=2$/m);

    // Dirty working tree -> fails.
    writeFileSync(join(repo.work, 'docs/untracked.mdx'), 'dirty\n');
    const dirty = runCli(repo.work, 'verify');
    assert.notEqual(dirty.status, 0);
    assert.match(dirty.stderr, /working tree is not clean/);
    rmSync(join(repo.work, 'docs/untracked.mdx'));

    // Touching a disallowed path in one commit and reverting it in a later commit
    // still fails verification even though the net diff is docs-only.
    repo.runGit('cherry-pick', '-x', badSha);
    repo.commitFile('packages/core/index.ts', 'export const v = 1;\n', 'revert: restore package file');
    const revertedDisallowed = runCli(repo.work, 'verify');
    assert.notEqual(revertedDisallowed.status, 0);
    assert.match(revertedDisallowed.stderr, /disallowed paths/);
    assert.match(revertedDisallowed.stderr, /packages\/core\/index\.ts/);
  });
});
