import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  disallowedPaths,
  formatGithubOutput,
  formatPrompt,
  isAllowedDocsPath,
  parseCheckpoint,
  parseCherryPickedCommits,
  resolveBaseSha,
  selectCandidates,
  type CandidateCommit,
} from './plan.ts';

const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SHA_C = 'cccccccccccccccccccccccccccccccccccccccc';

test('parseCherryPickedCommits extracts all 40-char cherry-pick trailers', () => {
  const log = [
    'docs: fix typo (#123)',
    '',
    `(cherry picked from commit ${SHA_A})`,
    '',
    'docs(pl): translate CI pages (#124)',
    '',
    `(cherry picked from commit ${SHA_B})`,
    '(cherry picked from commit shortsha)',
  ].join('\n');

  assert.deepEqual(parseCherryPickedCommits(log), new Set([SHA_A, SHA_B]));
});

test('selectCandidates skips already-picked commits while keeping order', () => {
  const commits: CandidateCommit[] = [
    { sha: SHA_A, subject: 'first', docFiles: ['docs/index.mdx'], otherFiles: [] },
    { sha: SHA_B, subject: 'second', docFiles: ['docs/web.mdx'], otherFiles: [] },
    { sha: SHA_C, subject: 'third', docFiles: ['examples/examples.json'], otherFiles: [] },
  ];

  const selected = selectCandidates(commits, new Set([SHA_B]));
  assert.deepEqual(
    selected.map((commit) => commit.sha),
    [SHA_A, SHA_C],
  );
});

test('isAllowedDocsPath permits docs, examples registry, icons, and the examples check map only', () => {
  for (const path of [
    'docs/quickstart.mdx',
    'docs/ja/index.mdx',
    'docs/examples/espresso/e2e.config.ts',
    'examples/examples.json',
    'examples/icons/vercel.svg',
    'scripts/check-docs-examples.ts',
  ]) {
    assert.equal(isAllowedDocsPath(path), true, path);
  }

  for (const path of [
    'packages/core/src/index.ts',
    '.changeset/new-feature.md',
    '.github/workflows/site.yml',
    'examples/next-app/package.json',
    'scripts/check-docs-versions.ts',
    'skills/e2e/SKILL.md',
    'package.json',
  ]) {
    assert.equal(isAllowedDocsPath(path), false, path);
  }
});

test('disallowedPaths returns only forbidden paths', () => {
  assert.deepEqual(
    disallowedPaths([
      'docs/index.mdx',
      'packages/e2e/src/cli.ts',
      'examples/examples.json',
      '.changeset/foo.md',
    ]),
    ['packages/e2e/src/cli.ts', '.changeset/foo.md'],
  );
});

test('formatGithubOutput wraps multiline values with the nonce delimiter', () => {
  assert.equal(
    formatGithubOutput('prompt', 'line 1\nline 2', 'deadbeef'),
    'prompt<<__DOCS_SYNC_deadbeef__\nline 1\nline 2\n__DOCS_SYNC_deadbeef__\n',
  );
});

test('formatPrompt includes candidates, unreleased context, and safety rules', () => {
  const prompt = formatPrompt({
    candidates: [
      {
        sha: SHA_A,
        subject: 'docs: clarify quickstart (#3000)',
        docFiles: ['docs/quickstart.mdx'],
        otherFiles: [],
      },
      {
        sha: SHA_B,
        subject: 'docs(migrate): add Espresso guide (#2959)',
        docFiles: ['docs/migrate/espresso.mdx', 'scripts/check-docs-examples.ts'],
        otherFiles: ['skills/migrate-to-e2e/SKILL.md'],
      },
    ],
    mergeBase: SHA_C,
    targetSha: SHA_B,
    pendingChangesets: ['.changeset/unify-app-context.md'],
    unreleasedCodeCommits: ['cd3ecba88 feat(core)!: unify app, context, and screen'],
  });

  assert.match(prompt, new RegExp(SHA_A));
  assert.match(prompt, new RegExp(SHA_B));
  assert.match(prompt, /\.changeset\/unify-app-context\.md/);
  assert.match(prompt, /unify app, context, and screen/);
  assert.match(prompt, /Never run `git push`/);
  assert.match(prompt, /pnpm run docs:check/);
});

test('parseCheckpoint accepts valid 40-char SHAs and rejects malformed payloads', () => {
  const valid = JSON.stringify({ mergeBase: SHA_A, docsHead: SHA_B, targetSha: SHA_C });
  assert.deepEqual(parseCheckpoint(valid), { mergeBase: SHA_A, docsHead: SHA_B, targetSha: SHA_C });
  assert.equal(parseCheckpoint('not-json'), undefined);
  assert.equal(parseCheckpoint(JSON.stringify({ mergeBase: 'short', docsHead: SHA_B, targetSha: SHA_C })), undefined);
  assert.equal(parseCheckpoint(JSON.stringify({ mergeBase: SHA_A, docsHead: SHA_B })), undefined);
});

test('resolveBaseSha advances only when the docs-live baseline matches', () => {
  const checkpoint = { mergeBase: SHA_A, docsHead: SHA_B, targetSha: SHA_C };

  assert.equal(
    resolveBaseSha({ mergeBase: SHA_A, docsHead: SHA_B, checkpoint, canAdvanceTo: () => true }),
    SHA_C,
  );
  // Release moved mergeBase: rescan from the new mergeBase.
  assert.equal(
    resolveBaseSha({ mergeBase: SHA_B, docsHead: SHA_B, checkpoint, canAdvanceTo: () => true }),
    SHA_B,
  );
  // docs-live tip moved: rescan from mergeBase.
  assert.equal(
    resolveBaseSha({ mergeBase: SHA_A, docsHead: SHA_C, checkpoint, canAdvanceTo: () => true }),
    SHA_A,
  );
  // Target not an ancestor / missing: fall back to mergeBase.
  assert.equal(
    resolveBaseSha({ mergeBase: SHA_A, docsHead: SHA_B, checkpoint, canAdvanceTo: () => false }),
    SHA_A,
  );
});
