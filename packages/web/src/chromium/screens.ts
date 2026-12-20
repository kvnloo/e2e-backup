import { EngineError, type EngineCall, type EngineScreen, type EngineScreens } from '@e2e-dev/core/engine';
import { NO_PAGE_OPEN } from '../tab-target.ts';
import { translateCdpError } from './errors.ts';
import { invalidState } from '../support.ts';
import type { ChromiumSurface, ChromiumTab } from './surface.ts';

function readTab(surface: ChromiumSurface, call: EngineCall, field: 'title' | 'url'): Promise<string> {
  return surface.guard(call, field, (operation) => {
    if (!surface.openTabs().some((tab) => surface.isOpen(tab))) throw invalidState(NO_PAGE_OPEN);
    return surface.onTab(operation, async ({ page }) => (field === 'title' ? page.title(operation) : page.url()));
  }, translateCdpError, 'full');
}

async function describe(surface: ChromiumSurface, tab: ChromiumTab): Promise<EngineScreen> {
  return { id: surface.idOf(tab), title: await tab.page.title(), location: tab.page.url() };
}

export function chromiumScreensOf(surface: ChromiumSurface): Required<EngineScreens> {
  return {
    url: (call) => readTab(surface, call, 'url'),
    title: (call) => readTab(surface, call, 'title'),
    list: (call) => surface.guard(call, 'screens', async () => {
      const tabs = surface.openTabs().filter((tab) => surface.isOpen(tab));
      const listed = await Promise.all(tabs.map(async (tab) => {
        try {
          return await describe(surface, tab);
        } catch (cause) {
          if (tab.page.isClosed()) return undefined;
          throw cause;
        }
      }));
      if (call.screenId !== undefined && !listed.some(Boolean)) throw invalidState(NO_PAGE_OPEN);
      return {
        screens: listed.filter((screen) => screen !== undefined),
        primaryId: listed[tabs.findIndex((tab) => surface.isFirst(tab))]?.id,
        activeId: listed[tabs.findIndex((tab) => surface.shownTab() === tab)]?.id,
      };
    }),
    focus: ({ id, foreground }, call) => surface.guard(call, 'screen', (current) => {
      if (foreground === true && !surface.worker.headed && surface.worker.settings.connect === undefined && surface.worker.leases === undefined) {
        throw new EngineError('UNSUPPORTED_CAPABILITY', 'cannot bring a headless browser window to the front; open the session with headed: true', { retryable: false });
      }
      return surface.showTab(surface.target(id).tab, current.signal, { foreground: foreground === true });
    }),
    close: ({ id }, call) => surface.guard(call, 'screen', () => surface.closeTab(surface.target(id).tab)),
    open: (call) => surface.guard(call, 'screen', async (current) => {
      const tab = await surface.openTab(current.signal);
      return { id: surface.idOf(tab), title: '', location: 'about:blank' };
    }),
  };
}
