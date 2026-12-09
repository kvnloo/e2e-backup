/** Compile-time assertions for the handle `web()` returns: named by this package, accepted wherever an engine handle is. */
import type { EngineHandle } from '@e2e-dev/core/engine';
import { web, type WebContextMembers, type WebEngine } from '../../src/index.ts';
import type { WebEngine as EntryWebEngine } from '../../src/engine-entry.ts';
import type { PlaywrightSurface } from '../../src/surface.ts';
import type { WebWorkerData } from '../../src/provider.ts';

void (web() satisfies WebEngine);
void (web() satisfies EngineHandle);
void (web() satisfies EngineHandle<PlaywrightSurface, WebWorkerData, 'web', WebContextMembers>);
declare const handle: EngineHandle<PlaywrightSurface, WebWorkerData, 'web', WebContextMembers>;
void (handle satisfies WebEngine);
void (handle satisfies EntryWebEngine);
void (web().platform satisfies 'web');
