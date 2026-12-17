/** Compile-time assertions for the handle `web()` returns: named by this package, accepted wherever an engine handle is. */
import { launch as launchCore, prepare } from '@e2e-dev/core';
import type { Engine } from '@e2e-dev/core/engine';
import { createTest, defineConfig, test as baseTest } from 'e2e';
import { test, web, type WebEngine, type WebExtension, type WebLaunchOptions, type WebOptions, type WebServedEngine } from '../../src/index.ts';
import type { WebEngine as EntryWebEngine } from '../../src/engine-entry.ts';
import type { WebResource } from '../../src/provider.ts';

void (web({ app: { url: 'https://app.example' } }) satisfies WebEngine);
void (web({ app: { url: 'https://app.example' } }) satisfies Engine);
void (web({ app: { url: 'https://app.example' } }) satisfies Engine<WebResource, 'web', WebExtension, WebLaunchOptions>);
declare const handle: Engine<WebResource, 'web', WebExtension, WebLaunchOptions>;
(handle satisfies WebEngine);
(handle satisfies EntryWebEngine);
(web({ app: { url: 'https://app.example' } }).platform satisfies 'web');

({ app: { service: 'frontend' } } satisfies WebOptions);
const frontend = web({ app: { service: 'frontend' } });
(frontend satisfies WebServedEngine<'frontend'>);
(frontend satisfies Engine);
(frontend.service satisfies 'frontend');
const services = { frontend: { url: 'http://localhost:8080', port: 8080 } };
void launchCore(frontend, { services });
void launchCore(prepare(frontend, { services }));
// @ts-expect-error a served engine needs its service at launch
void launchCore(frontend);
// @ts-expect-error prepare needs the service even when the launch comes later
prepare(frontend, { headed: true });
// @ts-expect-error the required service must expose its URL
void launchCore(frontend, { services: { frontend: { port: 8080 } } });
// @ts-expect-error a different key cannot supply the frontend
prepare(frontend, { services: { backend: services.frontend } });
// @ts-expect-error the literal service name survives the factory
(frontend satisfies WebServedEngine<'backend'>);
// @ts-expect-error misspelled viewport option
web({ app: { url: 'https://app.example' }, viewprot: { width: 800, height: 600 } });
// @ts-expect-error misspelled app permissions
web({ app: { url: 'https://app.example', permmissions: 'all' } });
// @ts-expect-error the browser needs a destination
web();
// @ts-expect-error app is required
web({});
// @ts-expect-error app needs a URL or service
web({ app: {} });
// @ts-expect-error a service and a fixed URL are mutually exclusive
web({ app: { service: 'frontend', url: 'https://app.example' } });

// `context` is a test fixture, on the engine's own `test` and inferred from a config.
test.beforeAll(({ platform }) => { platform satisfies unknown; });
// @ts-expect-error context is a test fixture: a suite hook does not get it
test.beforeAll(({ context }) => {
  context satisfies object;
});
const webConfig = { targets: [{ engine: web({ app: { url: 'https://app.example' } }) }] } as const;
const webConfigTest = baseTest.extend<{}, {}, typeof webConfig>();
webConfigTest('reads the web context', async ({ context }) => { await context.newScreen(); });
// @ts-expect-error context is a test fixture: a suite hook does not get it
webConfigTest.beforeAll(({ context }) => { context satisfies unknown; });

// createTest preserves the web context type on launch().
const createdWebTest = createTest(defineConfig({ targets: [{ engine: web({ app: { url: 'https://app.example' } }) }] }));
createdWebTest('preserves web context on launch()', async ({ launch }) => {
  const second = await launch({ name: 'second' });
  await second.cookies();
  await second.newScreen();
  await second.dispose();
});
