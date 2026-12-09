/**
 * `@e2e-dev/web` public surface: the `web()` engine factory, the types of
 * `context.browser` and the screens it adds to, and `test`, `describe`, and the hooks typed with that
 * fixture, so a test file registers from one import. `expect`,
 * `credentials`, and `secrets` come from `e2e` itself. Without `e2e`
 * installed, `web()` still loads and `test` throws when used.
 */

import type { WebFixtures } from './fixtures.ts';
import { runnerTest } from './runner-test.ts';

export * from './engine-entry.ts';
/** The engine factory as the default export: what `e2e mcp` calls when `open_session` names this package as its `engine`. */
export { default } from './engine-entry.ts';

/**
 * `test` typed with this engine's `app`, and its `context` (with
 * `context.browser`) and `screen`, whose screens are tabs. `browser` is a
 * fixture too, the deprecated alias of `context.browser`. The same runtime
 * `test` as `e2e`'s; only the fixture types differ.
 */
export const test = runnerTest().extend<WebFixtures>();

/** `describe` and the hooks, the same functions as `test.describe` and `test.beforeEach`, typed with this engine's fixtures. */
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
