import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LocatorExpression, TextPattern } from '@e2e-dev/core/engine';
import { call, openHandle, startWorker, testPage, type AnySurface, type AnyWorker, type OpenedHandle } from '../helpers/harness.ts';
import { querySelectorAllDeep, queryXPath } from '../../src/chromium/in-page/node-ops.ts';

const op = call({ timeoutMs: 15_000 });

const byRole = (role: string, name?: string): LocatorExpression => ({
  kind: 'query',
  query: {
    kind: 'role',
    value: { kind: 'string', value: role, exact: true },
    ...(name === undefined ? {} : { name: { kind: 'string', value: name, exact: true } }),
  },
});

const rawSelector = (value: string): LocatorExpression => ({ kind: 'custom', type: 'selector', value });

describe('Chromium CDP selector and role-query parity', () => {
  let worker: AnyWorker;
  let opened: OpenedHandle;
  let handle: AnySurface;
  let pwBrowser: Browser;
  let pwPage: Page;

  beforeAll(async () => {
    ({ worker } = await startWorker({}));
    opened = await openHandle(worker);
    handle = opened.handle;
    await handle.navigate({ url: 'about:blank' }, op);
    pwBrowser = await chromium.launch({ headless: true });
    pwPage = await pwBrowser.newPage();
  });

  afterAll(async () => {
    await pwBrowser?.close();
    await opened?.close();
    await worker?.dispose({ signal: AbortSignal.timeout(30_000) });
  });

  const setBoth = async (html: string, init?: () => void): Promise<void> => {
    const tab = await testPage(handle);
    await tab.setContent(html);
    await pwPage.setContent(html);
    if (init !== undefined) {
      await tab.evaluate(init);
      await pwPage.evaluate(init);
    }
  };

  const rawIds = async (selector: string): Promise<(string | undefined)[]> =>
    (await handle.locate(rawSelector(selector), op)).map((node) => node.testId);

  const pwIds = async (selector: string): Promise<(string | null)[]> =>
    pwPage.locator(selector).evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')));

  const expectSameAsPlaywright = async (selector: string, expected: readonly string[]): Promise<void> => {
    expect(await pwIds(selector)).toEqual(expected);
    expect(await rawIds(selector)).toEqual(expected);
  };

  it('reads a labelled control\'s own content, not its <label>, when its aria-labelledby lists itself, as Playwright does', async () => {
    await setBoth(`
      <label id="org" for="picker">Organization</label><button role="combobox" id="picker" aria-labelledby="org picker" data-testid="picker">Acme</button>
      <label id="alerts" for="toggle">Notifications</label><button role="switch" id="toggle" aria-labelledby="alerts toggle" aria-checked="false" data-testid="toggle">Off</button>
      <label for="email">Email</label><span id="kind">Work</span><input id="email" aria-labelledby="kind email" placeholder="you@example.test" data-testid="email">
    `);
    const names = async (role: string): Promise<(string | undefined)[][]> =>
      (await handle.locate(byRole(role), op)).map((node) => [node.testId, node.name]);
    expect(await pwPage.getByRole('combobox', { name: 'Organization Acme', exact: true }).getAttribute('data-testid')).toBe('picker');
    expect(await names('combobox')).toEqual([['picker', 'Organization Acme']]);
    expect(await names('switch')).toEqual([['toggle', 'Notifications Off']]);
    await expectSameAsPlaywright('role=switch[name="Notifications Off"]', ['toggle']);
    await expectSameAsPlaywright('role=textbox[name="Work"]', ['email']);
  });

  it('gives a <section> or <form> with a blank aria-label its landmark role, as Playwright does', async () => {
    await setBoth(`
      <section aria-label="Groceries" data-testid="named">Milk</section>
      <section aria-label="" data-testid="untitled">Untitled draft</section>
      <form aria-label="" data-testid="tags"><input aria-label="Tag"></form>
      <form aria-label=" " data-testid="colors"><input aria-label="Color"></form>
    `);
    const roleIds = async (role: string): Promise<(string | undefined)[]> =>
      (await handle.locate(byRole(role), op)).map((node) => node.testId);
    const pwRoleIds = async (role: 'region' | 'form'): Promise<(string | null)[]> =>
      pwPage.getByRole(role).evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')));
    expect(await pwRoleIds('region')).toEqual(['named', 'untitled']);
    expect(await roleIds('region')).toEqual(['named', 'untitled']);
    expect(await pwRoleIds('form')).toEqual(['tags', 'colors']);
    expect(await roleIds('form')).toEqual(['tags', 'colors']);
  });

  it('reads the text of a label nested in another label of the same control once, as Playwright does', async () => {
    await setBoth('<label>Notifications <label><input type="checkbox" role="switch" data-testid="alerts"><span>On</span></label></label>');
    expect(await pwPage.getByRole('switch', { name: 'Notifications On', exact: true }).count()).toBe(1);
    await expectSameAsPlaywright('role=switch[name="Notifications On"]', ['alerts']);
    expect((await handle.locate(byRole('switch', 'Notifications On'), op)).map((node) => [node.testId, node.name])).toEqual([['alerts', 'Notifications On']]);
  });

  it('filters icons by their own disabled state before reading the surrounding control', async () => {
    await setBoth(`
      <label for="q"><span role="img" aria-label="Info" data-testid="label">i</span></label><input id="q" disabled>
      <button disabled><span role="img" aria-label="Save" data-testid="button">icon</span></button>
    `);
    for (const disabled of [false, true]) {
      const matches = await handle.locate({
        kind: 'query',
        query: { kind: 'role', value: { kind: 'string', value: 'image', exact: true }, states: { disabled } },
      }, op);
      const ids = await pwPage.getByRole('img', { disabled }).evaluateAll((icons) => icons.map((icon) => icon.getAttribute('data-testid')));
      expect(ids).toEqual(disabled ? [] : ['label', 'button']);
      expect(matches.map((node) => node.testId)).toEqual(ids);
      for (const node of matches) expect(node.states?.disabled).toBe(true);
    }
  });

  it('filters implicit text roles by their own disabled state', async () => {
    await setBoth('<button disabled><strong>Save</strong></button>');
    for (const disabled of [false, true]) {
      const matches = await handle.locate({
        kind: 'query',
        query: { kind: 'role', value: { kind: 'string', value: 'strong', exact: true }, states: { disabled } },
      }, op);
      const count = await pwPage.getByRole('strong', { disabled }).count();
      expect(count).toBe(disabled ? 0 : 1);
      expect(matches).toHaveLength(count);
    }
  });

  it('matches the checked state of a menu item inside a checked control label', async () => {
    await setBoth(`
      <label for="gift"><span role="menuitemcheckbox" aria-checked="false">Wrap</span></label>
      <input type="checkbox" id="gift" checked>
    `);
    const matches = await handle.locate({
      kind: 'query',
      query: { kind: 'role', value: { kind: 'string', value: 'menuitemcheckbox', exact: true }, states: { checked: false } },
    }, op);
    expect(await pwPage.getByRole('menuitemcheckbox', { checked: false }).count()).toBe(1);
    expect(matches).toHaveLength(1);
  });

  it('reads a combobox\'s own content when its ariaLabelledByElements lists itself, as Playwright does', async () => {
    await setBoth('<span>Region</span><button role="combobox" aria-expanded="false" data-testid="region">West</button>', () => {
      const button = document.querySelector('button')!;
      button.ariaLabelledByElements = [document.querySelector('span')!, button];
    });
    expect(await pwPage.getByRole('combobox', { name: 'Region West', exact: true }).getAttribute('data-testid')).toBe('region');
    expect((await handle.locate(byRole('combobox'), op)).map((node) => [node.testId, node.name])).toEqual([['region', 'Region West']]);
  });

  it('aligns raw role= disabled states for native controls, options, optgroups, and shadow-isolated fieldsets', async () => {
    await setBoth(
      `
        <button disabled data-testid="native">Native</button>
        <div role="button" disabled data-testid="custom">Custom</div>
        <div aria-disabled="true"><button data-testid="desc">Desc</button></div>
        <ul><li aria-disabled="true" data-testid="li">Item</li></ul>
        <select disabled><option data-testid="opt-enabled">Berlin</option><option disabled data-testid="opt-disabled">Paris</option></select>
        <fieldset disabled data-testid="fs"><select><option data-testid="opt-fs-disabled">Rome</option><optgroup label="Fenced" data-testid="og-fs-disabled"><option>Milan</option></optgroup></select></fieldset>
        <fieldset disabled data-testid="fs-shadow"><div id="shadow-fs-host"></div></fieldset>
        <select disabled><optgroup label="Open" data-testid="og-enabled"><option>Oslo</option></optgroup><optgroup label="Closed" disabled data-testid="og-disabled"><option>Lima</option></optgroup></select>
      `,
      () => {
        document.getElementById('shadow-fs-host')!.attachShadow({ mode: 'open' }).innerHTML =
          '<select><option data-testid="opt-shadow-enabled">Tokyo</option></select>';
      },
    );
    await expectSameAsPlaywright('role=button[disabled=true]', ['native', 'desc']);
    await expectSameAsPlaywright('role=button[disabled=false]', ['custom']);
    await expectSameAsPlaywright('role=listitem[disabled=false]', ['li']);
    await expectSameAsPlaywright('role=option[name="Berlin"][disabled=false]', ['opt-enabled']);
    await expectSameAsPlaywright('role=option[name="Paris"][disabled=true]', ['opt-disabled']);
    await expectSameAsPlaywright('role=option[name="Rome"][disabled=true]', ['opt-fs-disabled']);
    await expectSameAsPlaywright('role=option[name="Tokyo"][disabled=false]', ['opt-shadow-enabled']);
    await expectSameAsPlaywright('role=option[name="Tokyo"][disabled=true]', []);
    await expectSameAsPlaywright('role=group[disabled=true][include-hidden]', ['og-fs-disabled', 'og-disabled']);
    await expectSameAsPlaywright('role=group[disabled=false][include-hidden]', ['fs', 'fs-shadow', 'og-enabled']);
  });

  it('reads the expanded state of a <details> role=button from its open attribute, as Playwright does', async () => {
    await setBoth(`
      <details role="button" open data-testid="open"><summary>Hint</summary>Mix blue and yellow.</details>
      <details role="button" data-testid="closed"><summary>Tip</summary>Add white.</details>
    `);
    const expandedIds = async (expanded: boolean): Promise<(string | undefined)[]> =>
      (await handle.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, states: { expanded } } }, op)).map(
        (node) => node.testId,
      );
    expect(await pwPage.getByRole('button', { expanded: true }).getAttribute('data-testid')).toBe('open');
    expect(await expandedIds(true)).toEqual(['open']);
    expect(await expandedIds(false)).toEqual(['closed']);
  });

  it('aligns raw role= checked and selected states when the page defines its own getters on the control', async () => {
    await setBoth(
      '<input type="checkbox" aria-label="Box" data-testid="box"><select size="2" aria-label="Plan"><option data-testid="basic">Basic</option><option selected data-testid="pro">Pro</option></select>',
      () => {
        Object.defineProperty(document.querySelector('[data-testid=box]'), 'checked', { configurable: true, get: () => true });
        Object.defineProperty(document.querySelector('[data-testid=basic]'), 'selected', { configurable: true, get: () => true });
      },
    );
    expect(await pwPage.locator('role=checkbox[checked=true]').count()).toBe(0);
    expect(await rawIds('role=checkbox[checked=true]')).toEqual([]);
    expect(await pwPage.locator('role=option[selected=true]').count()).toBe(1);
    expect(await rawIds('role=option[selected=true]')).toEqual(['pro']);
  });

  it('reads a button input\'s text from its native value, not a value getter the page defines on it, as Playwright does', async () => {
    await setBoth('<input type="button" value="Visa ending 1234" data-key="pm_1" data-testid="visa">', () => {
      const visa = document.querySelector<HTMLInputElement>('[data-testid=visa]')!;
      Object.defineProperty(visa, 'value', { configurable: true, get: () => visa.dataset['key'] });
    });
    const byHasText = (hasText: TextPattern): LocatorExpression => ({ kind: 'filter', source: byRole('button'), hasText });
    expect(await pwPage.getByText('Visa ending 1234', { exact: true }).count()).toBe(1);
    expect((await handle.locate({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Visa ending 1234', exact: true } } }, op)).map((node) => node.testId)).toEqual(['visa']);
    expect(await pwPage.getByRole('button').filter({ hasText: /Visa/ }).count()).toBe(1);
    expect((await handle.locate(byHasText({ kind: 'regexp', source: 'Visa', flags: '' }), op)).map((node) => node.testId)).toEqual(['visa']);
    expect(await pwPage.getByRole('button').filter({ hasText: 'pm_1' }).count()).toBe(0);
    expect(await handle.locate(byHasText({ kind: 'string', value: 'pm_1', exact: false }), op)).toEqual([]);
    for (const selector of ['text="Visa ending 1234"', 'role=button[name="Visa ending 1234"]']) {
      expect(await pwPage.locator(selector).count(), selector).toBe(1);
      expect(await rawIds(selector), selector).toEqual(['visa']);
    }
  });

  it('finds a native optgroup by the name its label attribute gives, as Playwright does', async () => {
    await setBoth(`
      <select multiple aria-label="Sessions">
        <optgroup label="Thursday" data-testid="thursday"><option>Intro</option></optgroup>
        <optgroup label="Friday" data-testid="friday"><option>Intro</option></optgroup>
      </select>
    `);
    expect(await pwPage.getByRole('group', { name: 'Friday', exact: true }).getAttribute('data-testid')).toBe('friday');
    expect((await handle.locate(byRole('group', 'Friday'), op)).map((node) => [node.testId, node.name])).toEqual([['friday', 'Friday']]);
    await expectSameAsPlaywright('role=group[name="Friday"]', ['friday']);
  });

  it('names a table without a caption by its summary attribute, as Playwright does', async () => {
    await setBoth(`
      <table summary="Projects" data-testid="projects"><tr><td>Archived</td></tr></table>
      <table summary="Ignored" data-testid="captioned"><caption>Invoices</caption><tr><td>Paid</td></tr></table>
    `);
    expect(await pwPage.getByRole('table', { name: 'Projects', exact: true }).getAttribute('data-testid')).toBe('projects');
    expect((await handle.locate(byRole('table', 'Projects'), op)).map((node) => [node.testId, node.name])).toEqual([['projects', 'Projects']]);
    await expectSameAsPlaywright('role=table[name="Projects"s]', ['projects']);
    await expectSameAsPlaywright('role=table[name="Invoices"s]', ['captioned']);
  });

  it('names a figure whose aria-labelledby target is empty with the empty name, not its figcaption, as Playwright does', async () => {
    await setBoth('<span id="variant"></span><figure aria-labelledby="variant" data-testid="photo"><img alt="Back view"><figcaption>Trail pack</figcaption></figure>');
    expect(await pwPage.getByRole('figure', { name: '', exact: true }).count()).toBe(1);
    await expectSameAsPlaywright('role=figure[name=""]', ['photo']);
    expect((await handle.locate(byRole('figure', ''), op)).map((node) => [node.testId, node.name])).toEqual([['photo', undefined]]);
  });

  it("aligns raw role= names read through aria-labelledby from an svg's desc only when the svg is hidden", async () => {
    await setBoth(`
      <button aria-labelledby="hidden-chart" data-testid="hidden-chart-ref">Details</button>
      <svg id="hidden-chart" style="display:none"><desc>Sales</desc><text>Up 20%</text></svg>
      <button aria-labelledby="shown-chart" data-testid="shown-chart-ref">Details</button>
      <svg id="shown-chart" width="10" height="10"><desc>Costs</desc><text>Down 5%</text></svg>
    `);
    await expectSameAsPlaywright('role=button[name="Sales Up 20%"s]', ['hidden-chart-ref']);
    await expectSameAsPlaywright('role=button[name="Down 5%"s]', ['shown-chart-ref']);
  });

  it('leaves aria-hidden text out of a raw role= name read through aria-labelledby from a slot with assigned content, as Playwright does', async () => {
    await setBoth('<guest-field><span slot="label">Guest <span aria-hidden="true">*</span></span></guest-field>', () => {
      document.querySelector('guest-field')!.attachShadow({ mode: 'open' }).innerHTML = '<slot name="label" id="label"></slot><input aria-labelledby="label" data-testid="guest">';
    });
    await expectSameAsPlaywright('role=textbox[name="Guest"]', ['guest']);
  });

  it('names a cell by the summary of a nested table without a caption, as Playwright does', async () => {
    await setBoth('<table><tr><td data-testid="report">Summary <table summary="Sales by region"><tr><td>East</td></tr></table></td></tr></table>');
    expect(await pwPage.getByRole('cell', { name: 'Summary Sales by region', exact: true }).getAttribute('data-testid')).toBe('report');
    expect((await handle.locate(byRole('cell', 'Summary Sales by region'), op)).map((node) => [node.testId, node.name])).toEqual([['report', 'Summary Sales by region']]);
    await expectSameAsPlaywright('role=cell[name="Summary Sales by region"s]', ['report']);
  });

  it('names a table with an empty caption by that caption, not its title, as Playwright does', async () => {
    await setBoth(`
      <table title="Unified patch" data-testid="patch"><caption></caption><tr><th scope="row">7</th><td>await backoff(attempt)</td></tr></table>
      <table title="Split patch" data-testid="nocap"><tr><th scope="row">8</th><td>return retry()</td></tr></table>
    `);
    expect(await pwPage.getByRole('table', { name: 'Unified patch', exact: true }).count()).toBe(0);
    expect(await handle.locate(byRole('table', 'Unified patch'), op)).toEqual([]);
    expect((await handle.locate(byRole('table', 'Split patch'), op)).map((node) => [node.testId, node.name])).toEqual([['nocap', 'Split patch']]);
    expect((await handle.locate(rawSelector('[data-testid="patch"]'), op)).map((node) => node.name ?? '')).toEqual(['']);
    await expectSameAsPlaywright('role=table[name="Unified patch"s]', []);
  });

  it('aligns raw role= names that hold a presentational icon, whose alt and title add nothing', async () => {
    await setBoth(`
      <button data-testid="pres-alt"><img role="presentation" alt="icon">Dismiss</button>
      <button data-testid="pres-title"><span role="none" title="Tip"></span>Open</button>
      <button data-testid="pres-global"><img role="none" aria-hidden="false" alt="icon">Close</button>
      <button data-testid="pres-svg"><svg role="presentation" width="10" height="10"><title>Star</title></svg>Save</button>
    `);
    await expectSameAsPlaywright('role=button[name="Dismiss"]', ['pres-alt']);
    await expectSameAsPlaywright('role=button[name="Open"]', ['pres-title']);
    await expectSameAsPlaywright('role=button[name="iconClose"]', ['pres-global']);
    await expectSameAsPlaywright('role=button[name="Save"]', ['pres-svg']);
  });

  it('leaves the title of an empty display: contents element slotted into a button out of its name, but keeps the shadow text of a display: contents host', async () => {
    await setBoth('<book-trip><span title="Discount" style="display:contents"></span></book-trip><pay-now><b>Pay</b></pay-now><button data-testid="save"><save-label style="display:contents"></save-label></button>', () => {
      document.querySelector('book-trip')!.attachShadow({ mode: 'open' }).innerHTML = '<button data-testid="book">Book <slot></slot></button>';
      document.querySelector('pay-now')!.attachShadow({ mode: 'open' }).innerHTML = '<button data-testid="pay"><span style="display:contents"><slot></slot></span></button>';
      document.querySelector('save-label')!.attachShadow({ mode: 'open' }).innerHTML = 'Save';
    });
    expect(await pwPage.getByRole('button', { name: 'Book', exact: true }).count()).toBe(1);
    await expectSameAsPlaywright('role=button[name="Book"]', ['book']);
    await expectSameAsPlaywright('role=button[name="Pay"]', ['pay']);
    expect(await rawIds('role=button[name="Save"]')).toEqual(['save']);
    const named = async (name: string) => (await handle.locate(byRole('button', name), op)).map((node) => [node.testId, node.name]);
    expect(await named('Book')).toEqual([['book', 'Book']]);
    expect(await named('Save')).toEqual([['save', 'Save']]);
  });

  it('leaves out raw role= cells of a presentational row or row group, but not of a table nested in one', async () => {
    await setBoth(`
      <table>
        <tr><th scope="col">Item</th><th scope="col">Available</th></tr>
        <tr><td data-testid="coffee">Coffee</td><td data-testid="stock">14</td></tr>
        <tr role="presentation"><td colspan="2">Last synced 09:30</td></tr>
        <tbody role="none"><tr><td>Archived</td></tr></tbody>
        <tr role="presentation"><td><table><tr><td data-testid="nested">Tea</td></tr></table></td></tr>
      </table>
    `);
    await expectSameAsPlaywright('role=cell', ['coffee', 'stock', 'nested']);
  });

  it('leaves the text of a visibility: collapse descendant out of a role name, as Playwright does', async () => {
    await setBoth(`
      <style>.hint::after { content: "Ctrl+O"; visibility: collapse; }</style>
      <div role="menu">
        <div role="menuitem" data-testid="save">Save <kbd style="visibility: collapse">Ctrl+S</kbd></div>
        <div role="menuitem" data-testid="open" class="hint">Open</div>
        <div role="menuitem" data-testid="print">Print <kbd style="display: contents; visibility: collapse">Ctrl+P</kbd></div>
      </div>
      <select id="shipping"><option data-testid="ship" style="visibility: collapse">Ship</option></select>
      <button aria-labelledby="shipping" data-testid="buy">Buy</button>
    `);
    expect(await pwPage.getByRole('menuitem', { name: 'Save', exact: true }).getAttribute('data-testid')).toBe('save');
    expect(await pwPage.getByRole('menuitem', { name: 'OpenCtrl+O', exact: true }).getAttribute('data-testid')).toBe('open');
    expect(await pwPage.getByRole('menuitem', { name: 'Print Ctrl+P', exact: true }).getAttribute('data-testid')).toBe('print');
    expect(await pwPage.getByRole('option', { name: 'Ship', exact: true }).getAttribute('data-testid')).toBe('ship');
    expect((await handle.locate(byRole('menuitem'), op)).map((node) => [node.testId, node.name])).toEqual([
      ['save', 'Save'],
      ['open', 'OpenCtrl+O'],
      ['print', 'Print Ctrl+P'],
    ]);
    expect((await handle.locate(byRole('option', 'Ship'), op)).map((node) => node.testId)).toEqual(['ship']);
    await expectSameAsPlaywright('role=menuitem[name="Save"s]', ['save']);
    await expectSameAsPlaywright('role=menuitem[name="Print Ctrl+P"s]', ['print']);
    await expectSameAsPlaywright('role=button[name="Ship"s]', ['buy']);
  });

  it('aligns raw role= names that any SVG element takes from its child title, not only an <svg>', async () => {
    await setBoth(`
      <svg width="100" height="40">
        <g role="button" data-testid="seat"><title>Seat A1</title><rect width="40" height="40"/></g>
        <a href="#b2" data-testid="seat-link"><title>Seat B2</title><rect x="50" width="40" height="40"/></a>
      </svg>
    `);
    await expectSameAsPlaywright('role=button[name="Seat A1"]', ['seat']);
    await expectSameAsPlaywright('role=link[name="Seat B2"]', ['seat-link']);
    await setBoth(`
      <svg width="100" height="40"><a href="#home" data-testid="home-link"><g role="img"><title>Home</title><rect width="40" height="40"/></g></a></svg>
      <svg width="100" height="40"><a href="#back" data-testid="back-link"><g role="group"><title>Back</title><rect width="40" height="40"/></g></a></svg>
    `);
    await expectSameAsPlaywright('role=link[name="Home"]', ['home-link']);
    await expectSameAsPlaywright('role=link[name="Back"]', ['back-link']);
    await setBoth(`
      <svg width="100" height="40"><a href="#x" data-testid="blank-title"><title> </title><title>Second</title><text y="20">Text</text></a></svg>
      <svg width="100" height="40"><foreignObject role="button" data-testid="html-title" width="100" height="40"><title>Bogus</title><span>Go</span></foreignObject></svg>
    `);
    await expectSameAsPlaywright('role=link[name=""]', ['blank-title']);
    await expectSameAsPlaywright('role=button[name="Go"]', ['html-title']);
  });

  it('names an SVG by the aria-label of its child title, as Playwright does', async () => {
    await setBoth(`
      <svg role="img" width="100" height="40" data-testid="chart"><title aria-label="Average price">Avg</title><path d="M0 20H100" stroke="green"/></svg>
    `);
    const named = async (name: string): Promise<(string | undefined)[][]> =>
      (await handle.locate(byRole('image', name), op)).map((node) => [node.testId, node.name]);
    expect(await pwPage.getByRole('img', { name: 'Average price', exact: true }).getAttribute('data-testid')).toBe('chart');
    expect(await pwPage.getByRole('img', { name: 'Avg', exact: true }).count()).toBe(0);
    expect(await named('Average price')).toEqual([['chart', 'Average price']]);
    expect(await named('Avg')).toEqual([]);
    await expectSameAsPlaywright('role=img[name="Average price"s]', ['chart']);
    await expectSameAsPlaywright('role=img[name="Avg"s]', []);
  });

  it('names a row by the label of an image button inside it, not its alt, as Playwright does', async () => {
    await setBoth(`
      <table><tr data-testid="invoice"><td>Invoice</td><td><input type="image" alt="PDF" id="pdf"></td></tr></table>
      <label for="pdf">Download</label>
    `);
    expect(await pwPage.getByRole('row', { name: 'Invoice Download', exact: true }).getAttribute('data-testid')).toBe('invoice');
    expect((await handle.locate(byRole('row', 'Invoice Download'), op)).map((node) => node.testId)).toEqual(['invoice']);
    await expectSameAsPlaywright('role=row[name="Invoice Download"s]', ['invoice']);
  });

  it('aligns raw role= shadow-host accname in default and include-hidden modes', async () => {
    await setBoth(
      `
        <x-box id="shadow-btn" role="button" data-testid="shadow-btn">Fallback</x-box>
        <button data-testid="inc-hidden"><span aria-hidden="true">Help</span> FAQ</button>
      `,
      () => {
        document.getElementById('shadow-btn')!.attachShadow({ mode: 'open' }).innerHTML = '<span>Shadow</span>';
      },
    );
    await expectSameAsPlaywright('role=button[name="Shadow"]', ['shadow-btn']);
    await expectSameAsPlaywright('role=button[name="FallbackShadow"]', []);
    await expectSameAsPlaywright('role=button[include-hidden=true][name="FallbackShadow"]', ['shadow-btn']);
    await expectSameAsPlaywright('role=button[include-hidden=true][name="Help FAQ"]', ['inc-hidden']);
  });

  it('aligns raw role= row names that hold a custom listbox, a hidden placeholder, a file input, a labelled button, and a hidden labelledby target', async () => {
    await setBoth(`
      <table>
        <tr data-testid="cy"><td>Cy</td><td><div role="listbox" aria-label="Plan"><div role="option" aria-selected="true">Pro</div><div role="option">Free</div></div></td></tr>
        <tr data-testid="ben"><td>Ben</td><td><select><option hidden selected>Select plan</option><option>Pro</option></select></td></tr>
        <tr data-testid="ada"><td>Ada</td><td><input type="file" accept=".csv"></td></tr>
        <tr data-testid="dan"><td>Dan</td><td><button id="mail">Send</button></td></tr>
        <tr data-testid="eva"><td>Eva</td><td><span hidden id="hint">Manage</span><button aria-labelledby="hint">Edit</button></td></tr>
      </table>
      <label for="mail">Notify</label>
    `);
    await expectSameAsPlaywright('role=row[name="Cy Pro"s]', ['cy']);
    await expectSameAsPlaywright('role=row[name="Ben"s]', ['ben']);
    await expectSameAsPlaywright('role=row[name="Ada Choose File"s]', ['ada']);
    await expectSameAsPlaywright('role=row[name="Dan Notify"s]', ['dan']);
    await expectSameAsPlaywright('role=row[name="Eva Edit"s]', ['eva']);
  });

  it('aligns raw role= names that use the value of a text input, select, or slider referenced directly by aria-labelledby', async () => {
    await setBoth(`
      <span id="verb">Ship to</span> <input id="city" value="Berlin">
      <button data-testid="ship" aria-labelledby="verb city">Ship</button>
      <span id="speed-label">Delivery</span>
      <select id="speed"><option>Standard</option><option selected>Express</option></select>
      <button data-testid="choose" aria-labelledby="speed-label speed">Choose</button>
      <span id="qty-label">Boxes</span> <input id="qty" type="range" min="1" max="9" value="3">
      <button data-testid="pack" aria-labelledby="qty-label qty">Pack</button>
      <input id="self" data-testid="self" value="Hamburg" aria-labelledby="self verb">
    `);
    await expectSameAsPlaywright('role=button[name="Ship to Berlin"s]', ['ship']);
    await expectSameAsPlaywright('role=button[name="Delivery Express"s]', ['choose']);
    await expectSameAsPlaywright('role=button[name="Boxes 3"s]', ['pack']);
    await expectSameAsPlaywright('role=textbox[name="Ship to"s]', ['self']);
  });

  it('aligns raw role= accname descendant exclusions, table/figure captions, aria-owns, block separators, placeholder types, and prohibited roles', async () => {
    await setBoth(`
      <style>.show-og[hidden] { display: block !important; }</style>
      <select>
        <optgroup hidden label="Hidden"><option data-testid="opt-hidden">One</option></optgroup>
        <optgroup hidden class="show-og" label="Shown"><option data-testid="opt-shown-override">Override</option></optgroup>
        <option data-testid="opt-vis">Two</option>
        <option data-testid="opt-label" label="Compact layout">Compact</option>
      </select>
      <button data-testid="opt-label-btn">Pick <select><option label="Large" data-testid="opt-label-inner">L</option></select></button>
      <div role="button" data-testid="status-btn">Inbox <span role="status" aria-labelledby="counter">3</span></div><span id="counter">Unread</span>
      <div role="button" data-testid="empty-block">Alpha<div></div>Beta</div>
      <input type="text" placeholder="Hello" data-testid="ph-text">
      <input type="date" placeholder="Hello" data-testid="ph-date">
      <input type="color" placeholder="Hello" data-testid="ph-color">
      <div role="textbox" contenteditable placeholder="Hello" data-testid="ph-editor"></div>
      <strong title="Label" data-testid="prohibited-strong">Word</strong>
      <p aria-label="Label" data-testid="prohibited-p">Para</p>
      <time aria-label="Label" data-testid="prohibited-time">noon</time>
      <button data-testid="note-btn">Inbox <span role="note">3</span></button>
      <button data-testid="tablist-btn">Inbox <span role="tablist">3</span></button>
      <button data-testid="math-btn">Inbox <math><mi>3</mi></math></button>
      <button aria-owns="owned-note" data-testid="owns-note-btn">Mail</button><span id="owned-note" role="note">9</span>
      <div role="button" data-testid="table-cap-btn">Open <table><caption>Q1</caption><tr><td>100</td></tr></table></div>
      <div role="button" data-testid="table-plain-btn">Open <table><tr><td>Report</td></tr></table></div>
      <div role="button" data-testid="table-title-btn">Open <table title="T"><tr><td>Summary</td></tr></table></div>
      <div role="button" data-testid="table-pres-btn">Open <table role="presentation"><caption>Cap</caption><tr><td>Cell</td></tr></table></div>
      <div role="button" data-testid="fig-aria-btn">Open <figure aria-label="Photo"><figcaption>Caption</figcaption></figure></div>
      <div role="button" aria-owns="owned-fig" data-testid="fig-owns-btn">Open <figure id="owned-fig" aria-label="Snap"></figure></div>
    `);
    await expectSameAsPlaywright('role=option', ['opt-shown-override', 'opt-vis', 'opt-label', 'opt-label-inner']);
    await expectSameAsPlaywright('role=option[name="Compact layout"]', ['opt-label']);
    await expectSameAsPlaywright('role=button[name="Pick Large"]', ['opt-label-btn']);
    await expectSameAsPlaywright('role=button[name="Inbox Unread"]', ['status-btn']);
    await expectSameAsPlaywright('role=button[name="Alpha Beta"]', ['empty-block']);
    await expectSameAsPlaywright('role=button[name="AlphaBeta"]', []);
    await expectSameAsPlaywright('role=textbox[name="Hello"]', ['ph-text']);
    expect(await pwPage.getByRole('textbox', { name: 'Hello', exact: true }).evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')))).toEqual(['ph-text']);
    expect((await handle.locate(byRole('textbox', 'Hello'), op)).map((node) => node.testId)).toEqual(['ph-text']);
    await expectSameAsPlaywright('role=strong[name="Label"]', []);
    await expectSameAsPlaywright('role=paragraph[name="Label"]', []);
    await expectSameAsPlaywright('role=time[name="Label"]', []);
    await expectSameAsPlaywright('role=button[name="Inbox"]', ['note-btn', 'tablist-btn', 'math-btn']);
    await expectSameAsPlaywright('role=button[name="Inbox 3"]', []);
    await expectSameAsPlaywright('role=button[name="Mail"]', ['owns-note-btn']);
    await expectSameAsPlaywright('role=button[name="Open Q1"]', ['table-cap-btn']);
    await expectSameAsPlaywright('role=button[name="Open Report"]', ['table-plain-btn']);
    await expectSameAsPlaywright('role=button[name="Open Summary"]', ['table-title-btn']);
    await expectSameAsPlaywright('role=button[name="Open Cap Cell"]', ['table-pres-btn']);
    await expectSameAsPlaywright('role=button[name="Open Photo"]', ['fig-aria-btn']);
    await expectSameAsPlaywright('role=button[name="Open Snap"]', ['fig-owns-btn']);
  });

  it('reads a located element hidden from the accessibility tree with the empty name Playwright reads', async () => {
    await setBoth(`
      <header aria-hidden="true"><button data-testid="menu" aria-label="Open menu">=</button></header>
      <div hidden><button data-testid="later" aria-label="Archive">A</button></div>
    `);
    const nameOf = async (value: string) =>
      (await handle.locate({ kind: 'query', query: { kind: 'testId', value: { kind: 'string', value, exact: true } } }, op)).map((node) => node.name ?? '');
    expect(await nameOf('menu')).toEqual(['']);
    expect(await nameOf('later')).toEqual(['']);
  });

  it('aligns raw role= descriptions for an empty error region, a repeated id, a progressbar, and a closed details', async () => {
    await setBoth(`
      <p><input aria-label="Code" title="Three capitals" aria-describedby="code-error" data-testid="code"><span id="code-error" role="alert"></span></p>
      <p><input aria-label="Email" aria-describedby="email-error email-error" data-testid="email"><span id="email-error" role="alert">Email required</span></p>
      <p><input aria-label="Password" aria-describedby="strength" data-testid="password"><span id="strength">Strength <span role="progressbar" aria-valuenow="20">Weak</span></span></p>
      <div><input aria-label="Coupon" aria-describedby="rules" data-testid="coupon"><div id="rules"><details><summary>Format</summary>Code <p>Three capitals</p></details></div></div>
      <div><input aria-label="Voucher" aria-describedby="voucher-rules" data-testid="voucher"><div id="voucher-rules" hidden><details><summary>Format</summary>Code <p>Three capitals</p></details></div></div>
    `);
    await expectSameAsPlaywright('role=textbox[name="Code"s][description=""s]', ['code']);
    await expectSameAsPlaywright('role=textbox[name="Email"s][description="Email required"s]', ['email']);
    await expectSameAsPlaywright('role=textbox[name="Password"s][description="Strength Weak"s]', ['password']);
    await expectSameAsPlaywright('role=textbox[name="Coupon"s][description="Format"s]', ['coupon']);
    await expectSameAsPlaywright('role=textbox[name="Voucher"s][description="Format Code Three capitals"s]', ['voucher']);
  });

  it('reads a located status, alert, or list item by its accessible name, which its text does not give, though the tree shows the text', async () => {
    await setBoth(`
      <output data-testid="saved">Changes saved.</output>
      <div role="status" aria-label="Sync" data-testid="sync">Done</div>
      <div role="alert" data-testid="alert">Disk almost full</div>
      <ul><li data-testid="item">Apples</li></ul>
    `);
    const located = async (role: string) => (await handle.locate(byRole(role), op)).map((node) => [node.testId, node.name ?? '']);
    expect(await located('status')).toEqual([['saved', ''], ['sync', 'Sync']]);
    expect(await located('alert')).toEqual([['alert', '']]);
    expect(await located('listitem')).toEqual([['item', '']]);
    expect(await pwPage.getByRole('status', { name: '', exact: true }).count()).toBe(1);
    const tree = JSON.stringify((await handle.observe({}, op)).root);
    expect(tree).toContain('"name":"Changes saved."');
    expect(tree).toContain('"name":"Apples"');
  });

  it('gives a located field an empty name, not its aria-placeholder or editor placeholder, though the tree shows the placeholder', async () => {
    await setBoth(`
      <div contenteditable="true" role="textbox" data-placeholder="Describe" data-testid="editor"><p><br></p></div>
      <div contenteditable="true" placeholder="Reason" data-testid="ce"></div>
      <textarea aria-placeholder="Notes" data-testid="notes"></textarea>
      <input aria-placeholder="Reference" data-testid="ref">
      <input placeholder="Postcode" data-testid="native">
    `);
    const located = (await handle.locate(rawSelector('[data-testid]'), op)).map((node) => [node.testId, node.name ?? '']);
    const unnamed = await pwPage.getByRole('textbox', { name: '', exact: true }).evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')));
    expect(unnamed).toEqual(['editor', 'notes', 'ref']);
    expect(located).toEqual([['editor', ''], ['ce', ''], ['notes', ''], ['ref', ''], ['native', 'Postcode']]);
    const tree = JSON.stringify((await handle.observe({}, op)).root);
    expect(tree).toContain('"name":"Describe"');
    expect(tree).toContain('"name":"Notes"');
  });

  it('reads a located file input as "Choose File" and a labelled button input by its value or default, never its label, as Playwright does', async () => {
    await setBoth(`
      <input type="file" data-testid="file">
      <input type="file" title="Upload essay" data-testid="essay">
      <label for="start">Ready?</label> <input type="submit" id="start" value="Start quiz" data-testid="start">
      <label for="go">Go now</label> <input type="button" id="go" data-testid="go">
      <label for="send">Send it</label> <input type="submit" id="send" data-testid="send">
      <label for="clear">Clear all</label> <input type="reset" id="clear" data-testid="clear">
    `);
    const nameOf = async (value: string) =>
      (await handle.locate({ kind: 'query', query: { kind: 'testId', value: { kind: 'string', value, exact: true } } }, op)).map((node) => node.name ?? '');
    expect(await pwPage.getByRole('button', { name: 'Choose File', exact: true }).count()).toBe(2);
    expect(await pwPage.getByRole('button', { name: 'Start quiz', exact: true }).getAttribute('data-testid')).toBe('start');
    expect(await nameOf('file')).toEqual(['Choose File']);
    expect(await nameOf('essay')).toEqual(['Choose File']);
    expect(await nameOf('start')).toEqual(['Start quiz']);
    for (const label of ['Go now', 'Send it', 'Clear all']) {
      expect(await pwPage.getByRole('button', { name: label, exact: true }).count()).toBe(0);
      expect(await handle.locate(byRole('button', label), op)).toEqual([]);
    }
    expect(await pwPage.getByRole('button', { name: 'Submit', exact: true }).getAttribute('data-testid')).toBe('send');
    expect(await pwPage.getByRole('button', { name: 'Reset', exact: true }).getAttribute('data-testid')).toBe('clear');
    expect(await nameOf('go')).toEqual(['']);
    expect(await nameOf('send')).toEqual(['Submit']);
    expect(await nameOf('clear')).toEqual(['Reset']);
  });

  it('leaves an aria-owns target inside a hidden container out of the owner name, as Playwright getByRole() does', async () => {
    await setBoth('<div role="tablist"><button role="tab" aria-owns="count" data-testid="tab">Events</button></div><div hidden><span id="count">10</span></div>');
    for (const [name, ids] of [['Events', ['tab']], ['Events10', []]] as const) {
      expect(await pwPage.getByRole('tab', { name, exact: true }).count(), name).toBe(ids.length);
      expect((await handle.locate(byRole('tab', name), op)).map((node) => node.testId), name).toEqual(ids);
    }
  });

  it('leaves text that content-visibility: hidden or a closed <details> does not render out of a role name, as Playwright does', async () => {
    await setBoth(`
      <button data-testid="appointments">Appointments <span style="content-visibility: hidden; display: inline-block"><span>Loading</span></span></button>
      <details id="copay"><summary>Copay</summary><p>Due on arrival</p></details>
      <button aria-labelledby="edit-copay copay" data-testid="edit"><span id="edit-copay">Edit</span></button>
      <details id="fee"><summary>Fee</summary>Due on arrival</details>
      <button aria-labelledby="edit-fee fee" data-testid="edit-fee"><span id="edit-fee">Edit</span></button>
    `);
    for (const [name, ids] of [['Appointments', ['appointments']], ['Edit Copay', ['edit']], ['Edit Fee', ['edit-fee']]] as const) {
      expect(await pwPage.getByRole('button', { name, exact: true }).evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')))).toEqual(ids);
      expect((await handle.locate(byRole('button', name), op)).map((node) => node.testId)).toEqual(ids);
    }
  });

  it('leaves an <output> in a label out of the name the label gives its control, as Playwright does', async () => {
    await setBoth(`
      <label>Budget <input type="range" value="100" data-testid="budget"> <output>100</output></label>
      <input type="range" aria-labelledby="level" data-testid="level"><output id="level" title="Volume">7</output>
    `);
    expect((await handle.locate(byRole('slider', 'Budget'), op)).map((node) => [node.testId, node.name])).toEqual([['budget', 'Budget']]);
    expect(await pwPage.getByRole('slider', { name: 'Budget', exact: true }).count()).toBe(1);
    await expectSameAsPlaywright('role=slider[name="Budget"]', ['budget']);
    await expectSameAsPlaywright('role=slider[name="Volume"]', ['level']);
  });

  it('aligns anchored regex text matching and shadow-root text suppression', async () => {
    await setBoth(
      '<button data-testid="outer">Save <span>or <b data-testid="deep">Save</b> as</span></button><div id="shadow-text" data-testid="shadow-text-host"></div>',
      () => {
        document.getElementById('shadow-text')!.attachShadow({ mode: 'open' }).innerHTML = 'Hello <span>or <b>Hello</b></span>';
      },
    );
    await expectSameAsPlaywright('button:text-matches("^Save")', ['outer']);
    await expectSameAsPlaywright('text=/^Save/', ['outer', 'deep']);
    await expectSameAsPlaywright('#shadow-text:text-is("Hello")', []);
    expect(await rawIds('text:light=/^Hello/')).toEqual([]);
  });

  it('leaves out a shadow host whose shadow root as a whole holds the text, as Playwright\'s getByText does', async () => {
    await setBoth('<x-price data-testid="price"></x-price><x-note data-testid="note"></x-note>', () => {
      document.querySelector('x-price')!.attachShadow({ mode: 'open' }).innerHTML = '<span>USD </span><b>42.00</b>';
      document.querySelector('x-note')!.attachShadow({ mode: 'open' }).innerHTML = 'Bare note';
    });
    const byText = (value: string, exact: boolean): LocatorExpression => ({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value, exact } } });
    for (const text of ['USD 42.00', 'Bare note']) {
      for (const exact of [true, false]) {
        expect(await pwPage.getByText(text, { exact }).count(), text).toBe(0);
        expect(await handle.locate(byText(text, exact), op), text).toEqual([]);
      }
    }
    await setBoth('<div data-testid="outer">Price: <x-price data-testid="host">USD </x-price></div>', () => {
      document.querySelector('x-price')!.attachShadow({ mode: 'open' }).innerHTML = '<slot></slot>42';
    });
    const regex = /^(?:Price:.*)?42$/;
    expect(await pwPage.getByText(regex).evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')))).toEqual(['outer']);
    const located = await handle.locate({ kind: 'query', query: { kind: 'text', value: { kind: 'regexp', source: regex.source, flags: regex.flags } } }, op);
    expect(located.map((node) => node.testId)).toEqual(['outer']);
  });

  it('keeps a regex getByText match whose direct children do not match, even when a deeper descendant does, as Playwright does', async () => {
    await setBoth(
      '<div data-testid="banner">Error: <span>the request failed with <code data-testid="code">Error 500</code></span></div><x-settings data-testid="host">Notifications overview</x-settings>',
      () => {
        document.querySelector('x-settings')!.attachShadow({ mode: 'open' }).innerHTML = '<slot></slot><button>Manage <strong data-testid="strong">Notifications</strong></button>';
      },
    );
    for (const [regex, expected] of [[/^Error/, ['banner', 'code']], [/^Notifications\b/, ['host', 'strong']]] as const) {
      expect(await pwPage.getByText(regex).evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')))).toEqual(expected);
      const located = await handle.locate({ kind: 'query', query: { kind: 'text', value: { kind: 'regexp', source: regex.source, flags: regex.flags } } }, op);
      expect(located.map((node) => node.testId)).toEqual(expected);
    }
  });

  it('keeps an or() inside a has filter in document order across an open shadow root, as outside the filter', async () => {
    await setBoth('<article data-testid="account"><div id="profile"></div><div data-testid="fallback">No priority</div></article>', () => {
      document.getElementById('profile')!.attachShadow({ mode: 'open' }).innerHTML = '<div data-testid="profile"><span data-testid="vip">Priority</span></div>';
    });
    const byTestId = (value: string, scope?: LocatorExpression): LocatorExpression => ({
      kind: 'query',
      query: { kind: 'testId', value: { kind: 'string', value, exact: true } },
      ...(scope === undefined ? {} : { scope }),
    });
    const preferred: LocatorExpression = { kind: 'index', index: 'first', source: { kind: 'union', left: byTestId('profile'), right: byTestId('fallback') } };
    const pwPreferred = pwPage.getByTestId('profile').or(pwPage.getByTestId('fallback')).first();
    expect(await pwPreferred.getAttribute('data-testid')).toBe('profile');
    expect(await pwPage.getByTestId('account').filter({ has: pwPreferred.getByTestId('vip') }).count()).toBe(1);
    expect((await handle.locate(preferred, op)).map((node) => node.testId)).toEqual(['profile']);
    expect(await handle.locate({ kind: 'filter', source: byTestId('account'), has: byTestId('vip', preferred) }, op)).toHaveLength(1);
  });

  it('keeps a selector list inside a has filter in document order across an open shadow root, as outside the filter', async () => {
    await setBoth('<article data-testid="ticket"><issue-tools></issue-tools><button>Reply</button></article>', () => {
      document.querySelector('issue-tools')!.attachShadow({ mode: 'open' }).innerHTML = '<a href="#">Details</a>';
    });
    const ticket: LocatorExpression = { kind: 'query', query: { kind: 'testId', value: { kind: 'string', value: 'ticket', exact: true } } };
    const reply = { kind: 'string', value: 'Reply', exact: false } as const;
    expect(await pwPage.getByTestId('ticket').filter({ has: pwPage.locator('a,button').last().filter({ hasText: 'Reply' }) }).count()).toBe(1);
    const lastReply: LocatorExpression = { kind: 'filter', source: { kind: 'index', index: 'last', source: rawSelector('a,button') }, hasText: reply };
    expect(await handle.locate({ kind: 'filter', source: ticket, has: lastReply }, op)).toHaveLength(1);
  });

  it("lists a scope host's own shadow matches before its slotted children's shadow matches", async () => {
    await setBoth('<x-drawer><button data-testid="light">Light</button><x-action></x-action></x-drawer>', () => {
      const drawer = document.querySelector('x-drawer')!;
      drawer.attachShadow({ mode: 'open' }).innerHTML = '<button data-testid="expand">Expand</button><slot></slot>';
      drawer.querySelector('x-action')!.attachShadow({ mode: 'open' }).innerHTML = '<button data-testid="close">Close</button>';
    });
    await expectSameAsPlaywright('x-drawer >> button', ['light', 'expand', 'close']);
  });

  it('finds a banner and contentinfo inside an element whose explicit role is not sectioning, as Playwright does', async () => {
    await setBoth(`
      <div role="feed region"><header data-testid="feed-header">Course updates</header><article>Quiz due</article></div>
      <div role="region" aria-label="Plain"><header data-testid="region-header">Inside region</header></div>
      <section role="tabpanel" aria-label="Dashboard"><header data-testid="tabpanel-header">Account home</header></section>
      <article role="tabpanel" aria-label="Activity"><footer data-testid="tabpanel-footer">Last sign-in: today</footer></article>
    `);
    expect(await pwPage.getByRole('banner').evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')))).toEqual(['feed-header', 'tabpanel-header']);
    expect((await handle.locate(byRole('banner'), op)).map((node) => node.testId)).toEqual(['feed-header', 'tabpanel-header']);
    expect(await pwPage.getByRole('contentinfo').evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')))).toEqual(['tabpanel-footer']);
    expect((await handle.locate(byRole('contentinfo'), op)).map((node) => node.testId)).toEqual(['tabpanel-footer']);
  });

  it('orders a single-selector :is() like its inner selector across an open shadow root, and a selector list in document order', async () => {
    await setBoth('<seat-map></seat-map><button class="seat" data-testid="9a">9A</button>', () => {
      document.querySelector('seat-map')!.attachShadow({ mode: 'open' }).innerHTML = '<button class="seat" data-testid="3a">3A</button>';
    });
    await expectSameAsPlaywright(':is(.seat)', ['9a', '3a']);
    await expectSameAsPlaywright(':where(.seat):visible', ['9a', '3a']);
    await expectSameAsPlaywright(':is(.seat, .berth)', ['3a', '9a']);
    await expectSameAsPlaywright(':is(:is(.seat, .berth))', ['3a', '9a']);
  });

  it('orders layout matches by the last layout pseudo-class, including one inside :is(), as Playwright does', async () => {
    await setBoth(`
      <style>button, div { display: block; width: 100px; height: 40px }</style>
      <div id="front">Front</div><button data-testid="1a">1A</button><button data-testid="2a">2A</button><div id="exit">Exit</div>
    `);
    await expectSameAsPlaywright('button:below(#front):above(#exit)', ['2a', '1a']);
    await expectSameAsPlaywright('button:above(#exit):below(#front)', ['1a', '2a']);
    await expectSameAsPlaywright(':is(button:above(#exit))', ['2a', '1a']);
    await expectSameAsPlaywright('button:is(:above(#exit))', ['2a', '1a']);
    await expectSameAsPlaywright(':is(button:above(#exit), span)', ['1a', '2a']);
    await expectSameAsPlaywright(':is(:is(button:above(#exit), span))', ['1a', '2a']);
  });

  it("evaluates :nth-match and layout anchors in a :scope selector after >> from the scope's parent, not once per scope", async () => {
    await setBoth(`
      <table>
        <tr><td data-testid="rent">Rent</td><td data-testid="rent-amount">$20</td></tr>
        <tr><td data-testid="fee">Fee</td><td data-testid="fee-amount">$2</td></tr>
      </table>
    `);
    await expectSameAsPlaywright('tr >> :scope > :nth-match(td, 2)', ['rent-amount']);
    await expectSameAsPlaywright('tr >> :is(:scope > :nth-match(td, 2))', ['rent-amount']);
    await expectSameAsPlaywright('tr >> :scope > td:below(td:text-is("$20"))', ['fee-amount', 'fee']);
    await expectSameAsPlaywright('tr >> :scope > :nth-match(:scope > td, 2)', ['rent-amount', 'fee-amount']);
    await expectSameAsPlaywright('tr >> > td:right-of(> td:text-is("Rent"))', ['rent-amount']);
    await expectSameAsPlaywright('tr >> > td:right-of(:nth-match(> td:text-is("Rent"), 1))', ['rent-amount']);
    await expectSameAsPlaywright('tr >> > :nth-match(td:right-of(> td:text-is("Fee")), 1)', ['fee-amount']);
    await expectSameAsPlaywright('tr >> :nth-match(td, 1)', ['rent', 'fee']);
  });

  it('validates CSS syntax up front while matching Playwright on empty-prefix non-CSS chains, shorthand quotes, and uppercase pseudo-classes', async () => {
    await setBoth(`
      <article data-testid="art">First</article>
      <time data-testid="date">2026-12-03</time>
      <div id="box" data-testid="box"><span data-testid="box-span">Hi</span></div>
      <section data-testid="sec-a"><button>A</button></section>
      <section data-testid="sec-b"><button>B</button></section>
      <button id='"ok"' data-testid="quoted">Yes</button>
      <button id="ok" data-testid="plain">OK</button>
    `);
    await expect(handle.locate(rawSelector('#absent >> css=div['), op)).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
    await expect(handle.locate(rawSelector('#absent >> :nth-match(div..x, 1)'), op)).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
    await expect(handle.locate(rawSelector('button:has(div[)'), op)).rejects.toMatchObject({ code: 'INVALID_LOCATOR' });
    await expectSameAsPlaywright('#absent >> xpath=///[', []);
    await expectSameAsPlaywright('#absent >> role=button[bogus=1]', []);
    await expectSameAsPlaywright('#absent >> text=/[/', []);
    await expectSameAsPlaywright('#absent >> :nth-match(span, 0)', []);
    await expectSameAsPlaywright('id="ok"', ['quoted']);
    await expectSameAsPlaywright('id=ok', ['plain']);
    await expectSameAsPlaywright('article:VISIBLE', ['art']);
    await expectSameAsPlaywright('article:HAS-TEXT("First")', ['art']);
    await expectSameAsPlaywright('time:text-is("\\32 026-12-03")', ['date']);
    await expectSameAsPlaywright('time:has-text("\\32 026")', ['date']);
    await expectSameAsPlaywright('article:has-text("Fi\\\nrst")', ['art']);
    await expectSameAsPlaywright('time:text-is("2026-\\\r\n12-03")', ['date']);
    await expectSameAsPlaywright('text="\\32 026-12-03"', []);
    await expectSameAsPlaywright('#box >> :SCOPE', ['box']);
    await expectSameAsPlaywright('#box >> :SCOPE > span', ['box-span']);
    await expectSameAsPlaywright(':is(:nth-match(span, 1), :nth-match(article, 1))', ['art', 'box-span']);

    const filtered: LocatorExpression = {
      kind: 'filter',
      source: rawSelector('section'),
      has: rawSelector(':NTH-MATCH(button, 1)'),
    };
    expect((await handle.locate(filtered, op)).map((node) => node.testId)).toEqual(['sec-a', 'sec-b']);
  });

  it('handles form controls named ownerDocument across display:contents forms and fallback ARIA role lists in check()', async () => {
    const tab = await testPage(handle);
    await setBoth(`
      <form id="empty-shadow-form"></form><input form="empty-shadow-form" name="ownerDocument">
      <form style="display:contents" data-testid="contents-form">Text<input name="ownerDocument"><button data-testid="go">Go</button></form>
      <div id="cb" role="toggle checkbox" aria-checked="false" tabindex="0">Subscribe</div>
      <div id="btn" role="button checkbox" aria-checked="false" tabindex="0">NotCheckbox</div>
    `);
    await tab.evaluate(() => {
      document.getElementById('cb')!.addEventListener('click', (event) => {
        const el = event.currentTarget as HTMLElement;
        el.setAttribute('aria-checked', el.getAttribute('aria-checked') === 'true' ? 'false' : 'true');
      });
    });
    await expectSameAsPlaywright('#empty-shadow-form >> form:has(button)', []);
    expect(await rawIds('role=button[name="Go"]')).toEqual(['go']);
    await expectSameAsPlaywright('form[data-testid="contents-form"]:visible', ['contents-form']);
    const parentShadowIds = await tab.evaluate(
      `(() => {
        const host = document.createElement('div');
        host.innerHTML = '<form><input name="parentElement"><select><option data-testid="shadow-parent-opt">Choice</option></select></form>';
        document.body.appendChild(host);
        try {
          const querySelectorAllDeep = ${querySelectorAllDeep.toString()};
          const queryXPath = ${queryXPath.toString()};
          return querySelectorAllDeep(host, 'role=option[name="Choice"][disabled=false]', queryXPath).map((el) => el.getAttribute('data-testid'));
        } finally {
          host.remove();
        }
      })()`,
    );
    expect(parentShadowIds).toEqual(['shadow-parent-opt']);

    const [cb] = await handle.locate(byRole('checkbox', 'Subscribe'), op);
    await handle.perform(cb!.ref, { kind: 'check' }, op);
    expect(await tab.evaluate(() => document.getElementById('cb')!.getAttribute('aria-checked'))).toBe('true');
    await handle.perform(cb!.ref, { kind: 'uncheck' }, op);
    expect(await tab.evaluate(() => document.getElementById('cb')!.getAttribute('aria-checked'))).toBe('false');

    const [btn] = await handle.locate(rawSelector('#btn'), op);
    await expect(handle.perform(btn!.ref, { kind: 'check' }, op)).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
  });

  it('reads a checkbox its label draws over no box as hidden, as Playwright does, though a role query and the tree still list it', async () => {
    await setBoth(`
      <label><input type="checkbox" data-testid="zero" style="appearance:none;width:0;height:0;border:0;margin:0;padding:0"> I agree to the terms</label>
      <label><input type="checkbox" data-testid="clipped" style="position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0 0 0 0)"> Send me updates</label>
    `);
    expect(await pwPage.getByRole('checkbox', { name: 'I agree to the terms', exact: true }).isVisible()).toBe(false);
    expect(await pwPage.getByTestId('clipped').isVisible()).toBe(true);
    const located = async (name: string) => (await handle.locate(byRole('checkbox', name), op)).map((node) => [node.testId, node.states?.hidden === true]);
    expect(await located('I agree to the terms')).toEqual([['zero', true]]);
    expect(await located('Send me updates')).toEqual([['clipped', false]]);
    const tree = JSON.stringify((await handle.observe({}, op)).root);
    expect(tree).toContain('"role":"checkbox","name":"I agree to the terms"');
    expect(tree).not.toContain('"hidden":true');
  });

  it('reads XPath, fills, and types on a page that replaced the global Document, as MooTools does', async () => {
    const tab = await testPage(handle);
    await setBoth('<input data-testid="name"><ul><li data-testid="a">a</li><li data-testid="b">b</li></ul>', () => {
      Reflect.set(window, 'Document', function Document() {});
    });
    await expectSameAsPlaywright('//li', ['a', 'b']);

    const [input] = await handle.locate(rawSelector('[data-testid="name"]'), op);
    await handle.perform(input!.ref, { kind: 'fill', value: 'Ada', sensitive: false }, op);
    await handle.keyboard.type({ text: '!', replace: false }, op);
    expect(await tab.evaluate(() => document.querySelector('input')!.value)).toBe('Ada!');
  });
});
