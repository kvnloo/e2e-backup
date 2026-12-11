---
name: writing-changesets
description: Write clear, scannable `.changeset/*.md` entries that produce useful `CHANGELOG.md` and GitHub release notes - verb-led one-line lead, code examples for new APIs, before/after diffs for breaking changes, and one file per audience/package impact. Use whenever adding, editing, or reviewing a changeset.
metadata:
  internal: true
---

# Writing changesets

Changesets become `CHANGELOG.md` and GitHub release notes verbatim. Write
for a user upgrading packages and skimming 30+ bullets in one release - not
for someone reading the PR diff.

## When to add one

- Add a `.changeset/<short-slug>.md` file for any user-visible change to a
  published package under `packages/`.
- Skip it for private `apps/`, docs-only edits, CI, tests, or internal
  refactors with no user-visible change.
- **One audience per changeset file.** When a PR changes two packages in
  different ways (for example, a new `@e2e-dev/web` option for test authors
  and an additive `@e2e-dev/core/engine` field for engine authors), write
  **separate** `.changeset/` files so each package's changelog describes
  what actually changed for its users.
- Never attach a `**Breaking:**` changeset to a package that did not break.

## Bump rules (`0.x`)

Enforced by `scripts/check-changeset-bumps.ts` in `pnpm check`:

- Feature, fix, improvement, or dependency bump: `patch`.
- Breaking change: `minor`, and the summary **must** open with
  `**Breaking:**`.
- Maintainer-called big release (`1.0`, launch): `minor` or `major`,
  opening with `**Release:**`.
- `e2e` and `@e2e-dev/core` are a `fixed` group, and `@e2e-dev/desktop`
  with its platform packages is a `fixed` group. List only the packages
  whose changelog should show the entry.

## Format

`@changesets/changelog-github` prints paragraph 1 inline right after
`- [#PR] [sha] Thanks @user! - ` and indents later paragraphs underneath.

1. **One-sentence lead line (~15-25 words).** Paragraph 1 is always a
   single, scannable sentence. Never put a wall of text in paragraph 1.
2. **Start with an imperative verb** (right after `**Breaking:** ` when
   breaking): `Add`, `Fix`, `Change`, `Remove`, `Deprecate`, `Update`,
   `Improve`, `Bump`.
3. **Name the exact surface in backticks up front** - the function, option,
   CLI flag, error code, or package - so a reader scanning a long release
   knows in one second whether it affects them.
4. **Say only what changed in the API or user-observable behavior.** Never
   explain how it works inside, defensive checks, validation edge cases, or
   internal error paths - those belong in `docs/reference/` or the PR body,
   never the changelog.
5. **Keep it short.**
   - Bug fix: **1 sentence** (2 max if a workaround or error code helps).
   - New feature: **1 sentence** + 3-8 line usage snippet + docs link.
   - Breaking change: **1 sentence** + `diff` migration snippet (and how to
     keep the old default when a default changes).
6. **Link to docs for the full rules** (`See [option](https://e2e.com/docs/...)`).
7. **Headings start at `####`.** Never use `##` or `###` inside a
   changeset (Changesets uses those for version and bump headings).
8. **Plain prose, no em or en dashes.** Run the same
   [unslop](../../../.claude/skills/unslop/SKILL.md) check as PR bodies.

## Templates

### Bug fix

One or two sentences. No essay, no internal file names.

```markdown
---
'e2e': patch
'@e2e-dev/core': patch
---

Fix `filter({ has })` and `or()` mixing the held screen and the active screen when combining `screen.locator()` with another locator.

Actions now stay scoped to the screen the locator came from, and combining locators from two different screens throws `INVALID_LOCATOR`.
```

### New feature

Lead sentence, short why/when paragraph, copy-pastable example, docs link.

````markdown
---
'e2e': patch
'@e2e-dev/core': patch
---

Add `snapshotPathTemplate` in `e2e.config.ts` to customize where `toHaveScreenshot` stores screenshots.

Use it to group snapshots in one folder or share baselines across operating systems. The default template is unchanged.

```ts
export default defineConfig({
  snapshotPathTemplate: '__screenshots__/{testFilePath}/{arg}-{target}{ext}',
});
```

See [snapshotPathTemplate](https://e2e.com/docs/reference/config#snapshotpathtemplate).
````

### Breaking change

`**Breaking:**` + imperative verb, short impact summary, `#### Migration`
with a `diff` block, and short bullets for secondary breakages.

````markdown
---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Require `engine` on every config target and remove the target-level `platform` key.

Targets now inherit their platform from their engine. Targets without `engine` or with `platform` fail with `INVALID_CONFIG`.

#### Migration

```diff
  targets: [{
    name: 'web',
-   platform: 'web',
    engine: web(),
  }]
```

- **API-only projects**: use a minimal `defineEngine()` target ([API testing](https://e2e.com/docs/api-testing#without-a-browser)); `e2e init --engine none` is removed.
- **Custom engines**: declare `platform` on `Engine` and `EngineHandle`.
- **MCP attach**: run the same `e2e` version for `e2e run` and `e2e mcp`.
````

### Engine contract / extension API

Write its own changeset file (or a dedicated paragraph for engine authors)
so test-user changelogs stay focused.

```markdown
---
'@e2e-dev/core': patch
'e2e': patch
---

Add optional `pointer?: 'mouse'` to `LocatorAction` (`tap`, `doubleTap`, `multiTap`) and `PointerAction` (`tap`) in `@e2e-dev/core/engine` and `e2e/engine`.

Touchscreen-emulating engines can read `pointer === 'mouse'` to dispatch mouse clicks for `click()` and `dblclick()` while keeping `tap()` as touch input. Existing engines can ignore it.
```

### Dependency bump

One line. Name a user-visible fix when the bump ships one.

```markdown
---
'e2e': patch
---

Bump `oxc-parser`, `oxc-transform`, and `@oxc-project/runtime` to 0.162.0.
```

## Reject in review

Flag as **Should fix** when a PR's changeset has any of these:

- Missing for a user-visible change to a published package, or added for a
  private/docs-only change.
- Paragraph 1 is a wall of text instead of a one-sentence verb-led summary.
- Vague opening that hides the affected API/surface ("A test whose...",
  "On Windows, a control...", "In some cases...").
- Adds a new public API/option or makes a breaking change with no code
  example or migration `diff`.
- Bundles unrelated packages together or attaches a `**Breaking:**` note to
  a package that did not break.
- Dumps internal implementation details, defensive checks, validation edge
  cases, or spec-style bullet lists that belong in `docs/reference/`.
- Uses `##` or `###` headings inside the changeset body.
