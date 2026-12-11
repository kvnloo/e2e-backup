<!--
Title: Conventional Commits, `!` for a breaking change. It becomes the squash commit.
Body: the context a reviewer cannot get from the diff. At most 120 visible words outside
code and <details> folds. Short bullets, no file lists, no checklist. Keep it true to
the latest commit: edit in place with every push that changes behavior or scope.
See .dev/skills/writing-pr/SKILL.md.
When CI is green and all review feedback is handled, comment `/ready` to ask for human review
(CONTRIBUTING.md#ready-for-human-review).
-->

## Why

<!-- 1-2 short plain sentences: the problem and who hits it. -->

## What

<!-- New or changed public API: short user-facing examples for test/config/CLI APIs
(before and after if changed), and the exported type/signature diff for public
contracts like e2e/engine or wire schemas. Then up to 3 short bullets (<= 20 words each)
on what changed for users. More go in a <details> fold. -->

-

## Trade-offs

<!-- Optional, delete if none. One short line each: **Chose X, not Y.** Why. -->

## Issue

<!-- Fixes #123. Required for fix, chore, test, perf, ci, build, and revert PRs (CONTRIBUTING.md#pull-requests). -->

## Verified

<!--
Up to three short bullets on what you saw. `Not run: ...` for what you could not check.
Exact commands and output go in a <details> fold. Then what the change calls for:
- A fix: the bug and the fix in a `| main | this PR |` table.
- A speedup, or a runner, agent, or engine change: the `pnpm bench:ab` output in the fold.
- Terminal output or UI: a recording from `pnpm record:terminal`.
- On-screen behavior: the video from `e2e run --video`.
-->

Ran it locally: yes | no - <why>

-
