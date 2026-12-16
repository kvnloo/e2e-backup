import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LocatorExpression, TextPattern } from '@e2e-dev/core/engine';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { bootWorker, call, shutdownWorker, testPage, type AnySurface, type BootedWorker } from '../helpers/harness.ts';

function byLabel(value: string, exact: boolean, visible?: boolean): LocatorExpression {
  const pattern: TextPattern = { kind: 'string', value, exact };
  return { kind: 'query', query: { kind: 'label', value: pattern, ...(visible === undefined ? {} : { visible }) } };
}

const rows: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'listitem', exact: true } } };

function rowsWith(has: LocatorExpression): LocatorExpression {
  return { kind: 'filter', source: rows, has };
}

function removeButtonOf(scope: LocatorExpression): LocatorExpression {
  return {
    kind: 'query',
    query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, name: { kind: 'string', value: 'Remove', exact: true } },
    scope,
  };
}

describe('an exact label query composed as a has filter', () => {
  let app: FixtureApp;
  let booted: BootedWorker | undefined;
  let handle: AnySurface;
  const op = call({ timeoutMs: 30_000 });
  const locate = (expression: LocatorExpression) => handle.locate(expression, op);
  const testIds = (expression: LocatorExpression) => locate(expression).then((nodes) => nodes.map((node) => node.testId));

  beforeAll(async () => {
    app = await startFixtureApp();
    booted = await bootWorker(app.url);
    ({ opened: { handle } } = booted);
    await handle.navigate({ url: `${app.url}/rows` }, op);
  });

  afterAll(async () => {
    await shutdownWorker(booted);
    await app.close();
  });

  it('keeps the exact predicate: one row for the exact label, two for the substring, as standalone', async () => {
    expect((await locate(byLabel('Name', true))).map((node) => node.name)).toEqual(['Name', '']);
    expect(await testIds(rowsWith(byLabel('Name', true)))).toEqual(['row-name', 'row-name-hidden']);
    expect(await testIds(rowsWith(byLabel('Name', false)))).toEqual(['row-last-name', 'row-name', 'row-name-hidden']);
    expect(await testIds(rowsWith(byLabel('Last Name', true)))).toEqual(['row-last-name']);
    expect(await testIds(rowsWith(byLabel('Nowhere', true)))).toEqual([]);
  });

  it('reads the label as the standalone query does: by its text content, an aria-hidden marker included', async () => {
    expect(await testIds(rowsWith(byLabel('Name*', true)))).toEqual(['row-name']);
    expect(await testIds(rowsWith(byLabel('Say "hi" >> now', true)))).toEqual(['row-quoted']);
  });

  it('keeps the visible flag when composed: a row whose matching input is hidden drops out', async () => {
    expect((await locate(byLabel('Name', true, true))).map((node) => node.states?.hidden)).toEqual([undefined]);
    expect(await testIds(rowsWith(byLabel('Name', true, true)))).toEqual(['row-name']);
    expect(await testIds(rowsWith(byLabel('Name', false, true)))).toEqual(['row-last-name', 'row-name']);
  });

  it('unions two queries in document order, counting an overlapping row once', async () => {
    const testId = (value: string): LocatorExpression => ({
      kind: 'query',
      query: { kind: 'testId', value: { kind: 'string', value, exact: true } },
    });
    const union: LocatorExpression = { kind: 'union', left: testId('row-quoted'), right: testId('row-last-name') };
    expect(await testIds(union)).toEqual(['row-last-name', 'row-quoted']);
    expect(await testIds({ kind: 'union', left: testId('row-quoted'), right: testId('row-quoted') })).toEqual(['row-quoted']);
    expect(await testIds({ kind: 'index', source: union, index: 'first' })).toEqual(['row-last-name']);
  });

  it('composes onto a position and a child query, and acts on the row it picked', async () => {
    const remove = removeButtonOf({ kind: 'index', source: rowsWith(byLabel('Name', true)), index: 'first' });
    const [button] = await locate(remove);
    expect(button).toBeDefined();
    await handle.perform(button!.ref, { kind: 'tap' }, op);
    expect(await testIds(rows)).toEqual(['row-last-name', 'row-quoted', 'row-name-hidden']);
    expect(await testIds(byLabel('Last Name', true))).toHaveLength(1);
  });

  it('does not fall through to aria-label when aria-labelledby resolves to an empty element', async () => {
    const page = await testPage(handle);
    await page.setContent(`
      <span id="empty"></span>
      <input aria-labelledby="empty" aria-label="Fallback" data-testid="empty-ref">
      <input aria-labelledby="missing" aria-label="Fallback" data-testid="missing-ref">
    `);
    expect(await testIds(byLabel('Fallback', false))).toEqual(['missing-ref']);
    expect(await testIds({ kind: 'query', query: { kind: 'label', value: { kind: 'regexp', source: 'Fallback', flags: '' } } })).toEqual(['missing-ref']);
  });

  it('finds a form by its label when named controls shadow ariaLabelledByElements', async () => {
    const page = await testPage(handle);
    await page.setContent(`
      <form aria-label="Sign up" data-testid="signup">
        <input name="ariaLabelledByElements"><input name="ariaLabelledByElements">
      </form>
      <span id="billing-label">Billing details</span>
      <form aria-labelledby="billing-label" aria-label="Fallback" data-testid="billing">
        <input name="ariaLabelledByElements"><input name="ariaLabelledByElements">
      </form>
      <span id="shipping-label">Shipping details</span>
      <input id="shipping" data-testid="shipping">
    `);
    await page.evaluate(() => {
      document.getElementById('shipping')!.ariaLabelledByElements = [document.getElementById('shipping-label')!];
    });
    expect(await testIds(byLabel('Sign up', false))).toEqual(['signup']);
    expect(await testIds(byLabel('Billing', false))).toEqual(['billing']);
    expect(await testIds(byLabel('Fallback', false))).toEqual([]);
    expect(await testIds(byLabel('Shipping', false))).toEqual(['shipping']);
  });

  it('reads one label source, aria-labelledby before aria-label before a <label>, as Playwright does', async () => {
    const page = await testPage(handle);
    await page.setContent(`
      <header><input type="search" aria-label="Search" data-testid="header-search"></header>
      <label for="members">Search</label><input id="members" type="search" aria-label="Search members" data-testid="members">
      <span id="team-heading">Team</span><input aria-labelledby="team-heading" aria-label="Search" data-testid="team">
      <label id="account-label" for="account" style="display: flex"><span>계정</span><span>번호</span></label>
      <input id="account" aria-labelledby="account-label" data-testid="account">
      <label id="email-label" for="email">Email <span aria-hidden="true">*</span></label>
      <input id="email" aria-labelledby="email-label" data-testid="email">
      <label id="card-label" for="card"><img alt="Visa" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="> Card number</label>
      <input id="card" aria-labelledby="card-label" data-testid="card">
    `);
    expect(await testIds(byLabel('Search', true))).toEqual(['header-search']);
    expect(await testIds(byLabel('Team', true))).toEqual(['team']);
    expect(await testIds(byLabel('계정번호', true))).toEqual(['account']);
    expect(await testIds(byLabel('Email *', true))).toEqual(['email']);
    expect(await testIds(byLabel('Card number', true))).toEqual(['card']);
  });

  it('reads no labels from a labels property an app keeps on another element', async () => {
    const page = await testPage(handle);
    await page.setContent(`
      <issue-card id="card">Fix login</issue-card>
      <script>document.getElementById('card').labels = ['urgent'];</script>
      <input aria-label="Assignee" data-testid="assignee">
    `);
    expect(await testIds(byLabel('Assignee', true))).toEqual(['assignee']);
    const observed = await handle.observe({}, op);
    expect(JSON.stringify(observed.root)).toContain('Fix login');
  });

  it('matches a label whose parts a flex layout blockifies as one word, and as the spaced name the tree shows', async () => {
    const page = await testPage(handle);
    await page.setContent(`
      <label for="account" style="display: flex"><span>계정</span><span>번호</span></label>
      <input id="account" data-testid="account">
    `);
    expect(await testIds(byLabel('계정번호', true))).toEqual(['account']);
    expect(await testIds(byLabel('계정 번호', true))).toEqual(['account']);
  });

  it('matches a field by the exact text of its hidden native label', async () => {
    const page = await testPage(handle);
    await page.setContent(`
      <label for="reference" hidden>Reference code</label>
      <input id="reference" data-testid="reference">
    `);
    expect(await testIds(byLabel('Reference code', true))).toEqual(['reference']);
  });

  it('keeps hidden children out of a label shown under an aria-hidden ancestor or in a zero-height box', async () => {
    const page = await testPage(handle);
    await page.setContent(`
      <div aria-hidden="true">
        <label for="email">Email <span aria-hidden="true">*</span></label>
        <input id="email" data-testid="email">
      </div>
      <label for="phone" style="display: block; height: 0">
        <span style="position: absolute">Phone</span><span hidden>Digits only</span>
      </label>
      <input id="phone" data-testid="phone">
    `);
    expect(await testIds(byLabel('Email', true))).toEqual(['email']);
    expect(await testIds(byLabel('Phone', true))).toEqual(['phone']);
  });

  it('matches a label that marks a word break with a zero-width space or a soft hyphen by the word without it', async () => {
    const page = await testPage(handle);
    await page.setContent(`
      <label>이름&#x200b;확인<input data-testid="confirm"></label>
      <label>Co&shy;worker<input data-testid="coworker"></label>
    `);
    expect(await testIds(byLabel('이름확인', true))).toEqual(['confirm']);
    expect(await testIds(byLabel('Coworker', true))).toEqual(['coworker']);
    expect(await testIds(byLabel('Co\u00adworker', true))).toEqual(['coworker']);
  });

  it('matches an NFD and NBSP label with an NFC exact label query, standalone and composed', async () => {
    const labelNfdNbsp = `Apple\u00A0${'계정'.normalize('NFD')}`;
    const page = await testPage(handle);
    await page.setContent(`
      <ul>
        <li data-testid="row-unicode-label">
          <label for="unicode-label-input"></label>
          <input id="unicode-label-input" data-testid="unicode-label-input">
        </li>
      </ul>
    `);
    await page.evaluate((labelText) => {
      const label = document.querySelector('label[for="unicode-label-input"]');
      if (label) label.textContent = labelText;
    }, labelNfdNbsp);
    expect(await testIds(byLabel('Apple 계정', true))).toEqual(['unicode-label-input']);
    expect(await testIds(rowsWith(byLabel('Apple 계정', true)))).toEqual(['row-unicode-label']);
  });
});
