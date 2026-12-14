/**
 * Pure helpers for `.github/workflows/docs-cherry-pick.yml`:
 * - identifies commits on `main` that have not yet been cherry-picked to `docs-live`;
 * - builds the agent prompt with the candidate commits and unreleased context;
 * - validates that cherry-picked commits on `docs-live` touch only allowed docs paths.
 */

/** The production documentation branch deployed to e2e.com. */
export const DOCS_BRANCH = 'docs-live';

/** A commit on `main` that touches documentation or the examples registry. */
export interface CandidateCommit {
  /** Full 40-character commit SHA on `main`. */
  sha: string;
  /** First line of the commit message. */
  subject: string;
  /** Changed paths under `docs/`, `examples/examples.json`, or `examples/icons/`. */
  docFiles: string[];
  /** Changed paths outside the allowed docs paths (e.g. `packages/`, `.changeset/`). */
  otherFiles: string[];
}

/** Input needed to build the Claude cherry-pick prompt. */
export interface PromptInput {
  candidates: readonly CandidateCommit[];
  mergeBase: string;
  targetSha: string;
  pendingChangesets: readonly string[];
  unreleasedCodeCommits: readonly string[];
}

/** Checkpoint recorded by a completed `docs-cherry-pick` run. */
export interface SyncCheckpoint {
  /** Merge-base of `origin/docs-live` and `origin/main` when the run evaluated. */
  mergeBase: string;
  /** `origin/docs-live` tip after the run completed (including any pushed commits). */
  docsHead: string;
  /** `main` commit SHA evaluated by that run. */
  targetSha: string;
}

/**
 * Parses a JSON checkpoint written by `cli.ts checkpoint`, or returns `undefined`
 * when the JSON is missing required 40-character commit SHAs.
 */
export function parseCheckpoint(raw: string): SyncCheckpoint | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  const sha = /^[0-9a-f]{40}$/;
  if (
    typeof record['mergeBase'] !== 'string' ||
    !sha.test(record['mergeBase']) ||
    typeof record['docsHead'] !== 'string' ||
    !sha.test(record['docsHead']) ||
    typeof record['targetSha'] !== 'string' ||
    !sha.test(record['targetSha'])
  ) {
    return undefined;
  }
  return {
    mergeBase: record['mergeBase'],
    docsHead: record['docsHead'],
    targetSha: record['targetSha'],
  };
}

/**
 * Picks the scan start commit for `plan`. Advances past `mergeBase` to the
 * previous run's `targetSha` only when the `docs-live` baseline (`mergeBase`
 * and `docsHead`) has not changed since that run; otherwise rescans from
 * `mergeBase` so commits previously blocked by an older `docs-live` baseline
 * are re-evaluated.
 */
export function resolveBaseSha(input: {
  mergeBase: string;
  docsHead: string;
  checkpoint: SyncCheckpoint | undefined;
  canAdvanceTo: (sha: string) => boolean;
}): string {
  const { mergeBase, docsHead, checkpoint, canAdvanceTo } = input;
  if (!checkpoint) return mergeBase;
  if (checkpoint.mergeBase !== mergeBase || checkpoint.docsHead !== docsHead) return mergeBase;
  return canAdvanceTo(checkpoint.targetSha) ? checkpoint.targetSha : mergeBase;
}

const CHERRY_PICK_TRAILER = /\(cherry picked from commit ([0-9a-f]{40})\)/g;

/**
 * Extracts full commit SHAs that `git cherry-pick -x` recorded in commit messages
 * on the `docs-live` branch.
 */
export function parseCherryPickedCommits(logOutput: string): Set<string> {
  const picked = new Set<string>();
  for (const match of logOutput.matchAll(CHERRY_PICK_TRAILER)) {
    const sha = match[1];
    if (sha) picked.add(sha);
  }
  return picked;
}

/**
 * Returns candidate commits that are not yet recorded as cherry-picked on `docs-live`,
 * preserving their chronological order.
 */
export function selectCandidates(
  commits: readonly CandidateCommit[],
  alreadyPicked: ReadonlySet<string>,
): CandidateCommit[] {
  return commits.filter((commit) => !alreadyPicked.has(commit.sha));
}

/**
 * Whether a repository-relative path is allowed to change in a cherry-pick onto
 * the `docs-live` branch.
 *
 * `scripts/check-docs-examples.ts` is included solely because new files under
 * `docs/examples/` must be registered there for `pnpm run docs:check` to pass.
 */
export function isAllowedDocsPath(path: string): boolean {
  return (
    path.startsWith('docs/') ||
    path === 'examples/examples.json' ||
    path.startsWith('examples/icons/') ||
    path === 'scripts/check-docs-examples.ts'
  );
}

/** Returns any repository-relative paths that must not be modified on the `docs-live` branch. */
export function disallowedPaths(paths: readonly string[]): string[] {
  return paths.filter((path) => !isAllowedDocsPath(path));
}

/** Formats a multiline GitHub Actions output entry with a collision-safe delimiter. */
export function formatGithubOutput(name: string, value: string, nonce: string): string {
  const delimiter = `__DOCS_SYNC_${nonce}__`;
  return `${name}<<${delimiter}\n${value}\n${delimiter}\n`;
}

/** Builds the agent prompt describing the candidate commits and cherry-pick rules. */
export function formatPrompt(input: PromptInput): string {
  const candidateLines = input.candidates.map((commit) => {
    const docSummary = commit.docFiles.slice(0, 12).join(', ') + (commit.docFiles.length > 12 ? `, ... (${commit.docFiles.length} total)` : '');
    const otherNote =
      commit.otherFiles.length > 0
        ? `\n  - Non-docs files in commit (${commit.otherFiles.length}): ${commit.otherFiles.slice(0, 8).join(', ')}${commit.otherFiles.length > 8 ? ', ...' : ''}`
        : '\n  - Non-docs files in commit: none';
    return `- \`${commit.sha}\` ${commit.subject}\n  - Docs files: ${docSummary}${otherNote}`;
  });

  const changesetLines =
    input.pendingChangesets.length > 0
      ? input.pendingChangesets.map((file) => `- \`${file}\``).join('\n')
      : '- (none)';

  const unreleasedLines =
    input.unreleasedCodeCommits.length > 0
      ? input.unreleasedCodeCommits
          .slice(0, 40)
          .map((line) => `- ${line}`)
          .join('\n') +
        (input.unreleasedCodeCommits.length > 40
          ? `\n- ... (${input.unreleasedCodeCommits.length - 40} more commits; inspect \`git log --oneline ${input.mergeBase}..${input.targetSha} -- packages/\`)`
          : '')
      : '- (none)';

  return [
    `You are maintaining the \`${DOCS_BRANCH}\` branch, which serves production documentation for the currently released npm packages.`,
    `The local workspace is already checked out on the \`${DOCS_BRANCH}\` branch.`,
    `The last release commit (merge-base of \`origin/${DOCS_BRANCH}\` and \`origin/main\`) is \`${input.mergeBase}\`.`,
    `The target \`main\` commit is \`${input.targetSha}\`.`,
    '',
    '## Task',
    '',
    'Evaluate each candidate commit on `main` below in chronological order. Cherry-pick ONLY documentation changes that are unrelated to unreleased package changes.',
    '',
    '## Candidate commits',
    '',
    ...candidateLines,
    '',
    '## Unreleased package context on `main` (since last release)',
    '',
    'Pending changesets on `origin/main` (inspect with `git show origin/main:<path>` when needed):',
    changesetLines,
    '',
    'Commits touching `packages/` since the last release:',
    unreleasedLines,
    '',
    '## Decision rules',
    '',
    '1. **Inspect each candidate commit** with `git show <sha>` before deciding.',
    '2. **Cherry-pick** a commit if its docs/examples changes apply cleanly to the currently released packages — for example:',
    '   - typo, grammar, wording, formatting, or style fixes;',
    '   - broken links, redirects, navigation, or image/logo fixes for already-released pages;',
    '   - new or updated guides, migration guides, or integration pages that only use already-released APIs;',
    '   - examples registry updates (`examples/examples.json`, `examples/icons/`) for already-released APIs;',
    `   - translations of content that already exists on the \`${DOCS_BRANCH}\` branch (do NOT cherry-pick translations that describe unreleased APIs or pages missing from \`${DOCS_BRANCH}\`).`,
    `3. **Skip** a commit if its docs changes document unreleased APIs, options, CLI flags, error codes, defaults, or behavior changes introduced in \`origin/${DOCS_BRANCH}..origin/main\`.`,
    '   - Pay special attention to docs-only PRs and translation PRs: a commit that only touches `docs/` can still document an unreleased feature from an earlier commit on `main`. Check the unreleased changesets and `packages/` diff whenever you are not sure.',
    `4. **When in doubt, skip.** Skipped changes will automatically ship when \`${DOCS_BRANCH}\` is force-pushed on the next release.`,
    '',
    '## How to cherry-pick',
    '',
    '- If a commit touches ONLY allowed paths (`docs/**`, `examples/examples.json`, `examples/icons/**`, `scripts/check-docs-examples.ts`):',
    '  run `git cherry-pick -x <sha>`.',
    '- If a commit also touches other files (such as `skills/`, `plugins/`, `CONTRIBUTING.md`, etc.) AND its docs changes are genuinely unrelated to unreleased code:',
    '  1. Run `git cherry-pick -x --no-commit <sha>` (or checkout only the allowed docs changes).',
    '  2. Restore all non-allowed files so `git status` shows ONLY allowed paths (`docs/**`, `examples/examples.json`, `examples/icons/**`, `scripts/check-docs-examples.ts`).',
    '     Only include `scripts/check-docs-examples.ts` if you cherry-picked new/updated files under `docs/examples/` that register in it.',
    '  3. Commit with the original subject and include the trailer `(cherry picked from commit <sha>)` in the commit message.',
    '- If a cherry-pick has a merge conflict because the same file also has unreleased edits on `main`:',
    '  - Resolve the conflict ONLY if you can cleanly apply the unrelated docs change without pulling in ANY unreleased API or behavior.',
    '  - Otherwise run `git cherry-pick --abort` and skip the commit.',
    '- Never modify `packages/`, `.changeset/`, `.github/`, `package.json`, `pnpm-lock.yaml`, or any other non-docs file.',
    '- Never run `git push`. The workflow verifies and pushes after you finish.',
    '',
    '## Verification before finishing',
    '',
    `If you created one or more commits on \`${DOCS_BRANCH}\`:`,
    '1. Run `pnpm run docs:check` and `pnpm run check:examples`.',
    '2. If either check fails because a cherry-picked commit depends on unreleased content (for example, an unreleased version number, missing English page, or unreleased example), revert that cherry-pick commit and re-run the checks until both pass.',
    '3. Ensure `git status` is completely clean before finishing.',
    '',
    'At the end, summarize which candidate commits were cherry-picked and which were skipped (with a one-line reason for each).',
  ].join('\n');
}
