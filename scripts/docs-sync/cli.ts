/**
 * CLI for `.github/workflows/docs-cherry-pick.yml`.
 *
 *   node scripts/docs-sync/cli.ts plan
 *   node scripts/docs-sync/cli.ts verify
 *   node scripts/docs-sync/cli.ts checkpoint
 *
 * `plan` inspects `origin/docs-live` and `origin/main` to find candidate commits on
 * `main` that touch `docs/`, `examples/examples.json`, or `examples/icons/` and
 * have not been cherry-picked to `docs-live` yet. It writes `has-candidates`,
 * `candidate-count`, and `prompt` to `GITHUB_OUTPUT`.
 *
 * `verify` checks the local `docs-live` checkout after the agent finishes: clean
 * working tree, fast-forward linear history from `origin/docs-live`, and every
 * outgoing commit touching only allowed docs paths. It writes `has-commits` and
 * `commit-count` to `GITHUB_OUTPUT`.
 *
 * `checkpoint` records the evaluated `main` SHA together with the `docs-live`
 * baseline (`mergeBase` and `docsHead`) so the next run only skips commits that
 * were evaluated against the same `docs-live` state.
 */

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  DOCS_BRANCH,
  disallowedPaths,
  formatGithubOutput,
  formatPrompt,
  isAllowedDocsPath,
  parseCheckpoint,
  parseCherryPickedCommits,
  resolveBaseSha,
  selectCandidates,
  type CandidateCommit,
  type SyncCheckpoint,
} from './plan.ts';

const DOCS_REMOTE_REF = `origin/${DOCS_BRANCH}`;
const DOCS_PATHSPECS = ['docs', 'examples/examples.json', 'examples/icons'];

/** Runs a git command and returns trimmed stdout. */
function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

/** Whether `ancestor` is an ancestor of `descendant`. */
function isAncestor(ancestor: string, descendant: string): boolean {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Whether `ref` resolves to a commit object in the local repository. */
function commitExists(ref: string): boolean {
  try {
    execFileSync('git', ['cat-file', '-e', `${ref}^{commit}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Appends a single-line or multiline output to `GITHUB_OUTPUT` when set. */
function writeOutput(name: string, value: string): void {
  const outputFile = process.env['GITHUB_OUTPUT'];
  if (!outputFile) return;
  if (value.includes('\n')) {
    appendFileSync(outputFile, formatGithubOutput(name, value, randomBytes(8).toString('hex')));
  } else {
    appendFileSync(outputFile, `${name}=${value}\n`);
  }
}

/** Splits non-empty lines from git command output. */
function lines(output: string): string[] {
  return output ? output.split('\n').filter((line) => line.length > 0) : [];
}

/** Runs a git command producing `-z` NUL-delimited records and returns raw unquoted paths. */
function gitNullRecords(...args: string[]): string[] {
  const raw = execFileSync('git', args, { encoding: 'utf8' });
  return raw ? raw.split('\0').filter((entry) => entry.length > 0) : [];
}

/** Collects file metadata for each candidate commit SHA. */
function describeCommit(sha: string): CandidateCommit {
  const subject = git('show', '-s', '--format=%s', sha);
  const files = gitNullRecords('diff-tree', '--no-commit-id', '--name-only', '-z', '-r', '--root', sha);
  const docFiles = files.filter((file) => isAllowedDocsPath(file));
  const otherFiles = files.filter((file) => !isAllowedDocsPath(file));
  return { sha, subject, docFiles, otherFiles };
}

/** Loads the previous run's checkpoint from `CHECKPOINT_FILE` when present. */
function loadCheckpoint(): SyncCheckpoint | undefined {
  const file = process.env['CHECKPOINT_FILE']?.trim();
  if (!file || !existsSync(file)) return undefined;
  return parseCheckpoint(readFileSync(file, 'utf8'));
}

/** Computes candidate commits and builds the agent prompt. */
function runPlan(): void {
  const targetRef = process.env['TARGET_SHA'] || 'origin/main';
  const targetSha = git('rev-parse', '--verify', `${targetRef}^{commit}`);
  const docsHead = git('rev-parse', '--verify', `${DOCS_REMOTE_REF}^{commit}`);
  const mergeBase = git('merge-base', DOCS_REMOTE_REF, targetSha);
  const singleCommitInput = process.env['COMMIT_SHA']?.trim() ?? '';

  let candidateShas: string[];
  if (singleCommitInput) {
    const resolved = git('rev-parse', '--verify', `${singleCommitInput}^{commit}`);
    if (!isAncestor(resolved, 'origin/main')) {
      throw new Error(`commit ${resolved} is not on origin/main`);
    }
    if (isAncestor(resolved, DOCS_REMOTE_REF)) {
      console.log(`Commit ${resolved} is already in ${DOCS_REMOTE_REF} history; nothing to cherry-pick.`);
      writeOutput('has-candidates', 'false');
      writeOutput('candidate-count', '0');
      return;
    }
    const touched = gitNullRecords(
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-z',
      '-r',
      '--root',
      resolved,
      '--',
      ...DOCS_PATHSPECS,
    );
    candidateShas = touched.length > 0 ? [resolved] : [];
  } else {
    const checkpoint = loadCheckpoint();
    const baseSha = resolveBaseSha({
      mergeBase,
      docsHead,
      checkpoint,
      canAdvanceTo: (sha) => commitExists(sha) && isAncestor(mergeBase, sha) && isAncestor(sha, targetSha),
    });
    console.log(`Scanning ${baseSha.slice(0, 12)}..${targetSha.slice(0, 12)} (merge-base ${mergeBase.slice(0, 12)})`);
    candidateShas = lines(
      git('log', '--first-parent', '--no-merges', '--reverse', '--format=%H', `${baseSha}..${targetSha}`, '--', ...DOCS_PATHSPECS),
    );
  }

  const docsLog = git('log', '--format=%B', `${mergeBase}..${DOCS_REMOTE_REF}`);
  const alreadyPicked = parseCherryPickedCommits(docsLog);
  const candidates = selectCandidates(candidateShas.map(describeCommit), alreadyPicked);

  writeOutput('candidate-count', String(candidates.length));
  if (candidates.length === 0) {
    console.log('No unpicked docs commits to evaluate.');
    writeOutput('has-candidates', 'false');
    return;
  }

  const pendingChangesets = gitNullRecords('ls-tree', '--name-only', '-z', `${targetSha}:.changeset`)
    .filter((name) => name.endsWith('.md') && name !== 'README.md')
    .map((name) => `.changeset/${name}`);

  const unreleasedCodeCommits = lines(
    git('log', '--first-parent', '--no-merges', '--oneline', `${mergeBase}..${targetSha}`, '--', 'packages'),
  );

  const prompt = formatPrompt({
    candidates,
    mergeBase,
    targetSha,
    pendingChangesets,
    unreleasedCodeCommits,
  });

  console.log(`Found ${candidates.length} candidate commit(s): ${candidates.map((c) => c.sha.slice(0, 9)).join(', ')}`);
  writeOutput('has-candidates', 'true');
  writeOutput('prompt', prompt);
}

/** Verifies the local `docs-live` branch state after the agent run. */
function runVerify(): void {
  const gitDir = git('rev-parse', '--git-dir');
  if (existsSync(join(gitDir, 'CHERRY_PICK_HEAD'))) {
    throw new Error('cherry-pick is still in progress (CHERRY_PICK_HEAD exists)');
  }

  const dirty = git('status', '--porcelain');
  if (dirty.length > 0) {
    throw new Error(`working tree is not clean after agent run:\n${dirty}`);
  }

  if (!isAncestor(DOCS_REMOTE_REF, 'HEAD')) {
    throw new Error(`HEAD is not a fast-forward descendant of ${DOCS_REMOTE_REF}`);
  }

  const merges = lines(git('rev-list', '--merges', `${DOCS_REMOTE_REF}..HEAD`));
  if (merges.length > 0) {
    throw new Error(`merge commits are not allowed on ${DOCS_BRANCH}: ${merges.join(', ')}`);
  }

  const outgoing = lines(git('rev-list', '--reverse', `${DOCS_REMOTE_REF}..HEAD`));
  writeOutput('commit-count', String(outgoing.length));
  if (outgoing.length === 0) {
    console.log(`No commits were cherry-picked onto ${DOCS_BRANCH}.`);
    writeOutput('has-commits', 'false');
    return;
  }

  const allTouched = new Set<string>();
  for (const sha of outgoing) {
    const commitFiles = gitNullRecords('diff-tree', '--no-commit-id', '--name-only', '-z', '-r', '--root', sha);
    const bad = disallowedPaths(commitFiles);
    if (bad.length > 0) {
      throw new Error(
        `commit ${sha} modified disallowed paths outside docs/examples:\n${bad.map((p) => `- ${p}`).join('\n')}`,
      );
    }
    for (const file of commitFiles) allTouched.add(file);
  }

  console.log(`Verified ${outgoing.length} cherry-picked commit(s) touching ${allTouched.size} allowed file(s).`);
  writeOutput('has-commits', 'true');
}

/** Writes the checkpoint JSON for the current `docs-live` HEAD and evaluated `main` SHA. */
function runCheckpoint(): void {
  const outFile = process.env['CHECKPOINT_OUT_FILE']?.trim();
  if (!outFile) {
    throw new Error('CHECKPOINT_OUT_FILE must be set for checkpoint');
  }
  const targetRef = process.env['TARGET_SHA'] || 'origin/main';
  const targetSha = git('rev-parse', '--verify', `${targetRef}^{commit}`);
  const docsHead = git('rev-parse', '--verify', 'HEAD^{commit}');
  const mergeBase = git('merge-base', docsHead, targetSha);
  const checkpoint: SyncCheckpoint = { mergeBase, docsHead, targetSha };
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(checkpoint, null, 2)}\n`);
  console.log(
    `Wrote checkpoint (mergeBase=${mergeBase.slice(0, 12)}, docsHead=${docsHead.slice(0, 12)}, target=${targetSha.slice(0, 12)})`,
  );
}

const command = process.argv[2];
switch (command) {
  case 'plan':
    runPlan();
    break;
  case 'verify':
    runVerify();
    break;
  case 'checkpoint':
    runCheckpoint();
    break;
  default:
    process.stderr.write('usage: node scripts/docs-sync/cli.ts <plan|verify|checkpoint>\n');
    process.exit(2);
}
