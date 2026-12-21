import { existsSync, mkdirSync, renameSync, rmdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { EngineCall, LocatorExpression, SemanticNode, VideoFile, VideoSegment } from '@e2e-dev/core/engine';
import { web, type WebEngine } from '../../src/index.ts';
import { selectorNode } from '../../src/locators.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { chromiumOf, testPage, type TestPage, appAt, call, openHandle, startWorker, type AnySurface, type AnyWorker } from '../helpers/harness.ts';
import { blobBytes, decodePng } from '../helpers/png.ts';

function videoFiles(segments: readonly VideoSegment[]): VideoFile[] {
  return segments.map((segment) => {
    if (!('data' in segment)) throw new Error(`expected a video file, got a link to ${segment.url}`);
    return segment;
  });
}

const cleanup = () => ({ signal: AbortSignal.timeout(30_000) });

function operation(signal = new AbortController().signal): EngineCall {
  return call({ signal, timeoutMs: 30_000 });
}

function byRole(role: string): LocatorExpression {
  return { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: role, exact: true } } };
}

function* walk(node: SemanticNode): Generator<SemanticNode> {
  yield node;
  for (const child of node.children ?? []) yield* walk(child);
}

async function videoFrame(
  page: TestPage,
  webm: Buffer,
  frame: 'last' | 'withStripe' = 'last',
): Promise<{ width: number; height: number; padded: number; inked: number }> {
  return page.evaluate(async ({ bytes, selection }) => {
    const video = document.createElement('video');
    video.muted = true;
    video.src = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'video/webm' }));
    await new Promise<void>((resolve, reject) => {
      video.addEventListener('loadedmetadata', () => resolve(), { once: true });
      video.addEventListener('error', () => reject(new Error('the recording did not decode')), { once: true });
    });
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const context = canvas.getContext('2d')!;
    if (selection === 'withStripe') {
      for (let position = 0.1; position < video.duration; position += 0.1) {
        await new Promise<void>((resolve) => {
          video.addEventListener('seeked', () => resolve(), { once: true });
          video.currentTime = position;
        });
        context.drawImage(video, 0, 0);
        if (context.getImageData(0, canvas.height - 1, 1, 1).data[0]! < 100) break;
      }
    } else {
      await video.play();
      await new Promise<void>((resolve) => {
        video.addEventListener('ended', () => resolve(), { once: true });
        setTimeout(resolve, 5_000);
      });
    }
    context.drawImage(video, 0, 0);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    let padded = 0;
    let inked = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i]!;
      const g = data[i + 1]!;
      const b = data[i + 2]!;
      if (r === g && g === b && r > 120 && r < 136) padded += 1;
      else if (r < 200 || g < 200 || b < 200) inked += 1;
    }
    const total = data.length / 4;
    return { width: canvas.width, height: canvas.height, padded: padded / total, inked: inked / total };
  }, { bytes: [...webm], selection: frame });
}

async function waitForPaint(handle: AnySurface): Promise<void> {
  const page = await testPage(handle);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

function startOn(engine: WebEngine, app: FixtureApp): Promise<AnyWorker> {
  return startWorker(engine, { app: appAt(`${app.url}/`) }).then(({ worker }) => worker);
}

async function withHandle(engine: WebEngine, app: FixtureApp, body: (handle: AnySurface) => Promise<void>): Promise<void> {
  const worker = await startOn(engine, app);
  try {
    const opened = await openHandle(worker);
    try {
      await body(opened.handle);
    } finally {
      await opened.close();
    }
  } finally {
    await worker.dispose(cleanup());
  }
}

async function openHome(engine: WebEngine, handle: AnySurface, app: FixtureApp): Promise<string> {
  await handle.navigate({ url: `${app.url}/` }, operation());
  const nodes = await handle.locate(byRole('heading'), operation());
  return nodes[0]?.name ?? '';
}

describe('web engine lifecycle', () => {
  let app: FixtureApp;

  beforeAll(async () => {
    app = await startFixtureApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('opens handles that declare the full deterministic tier', async () => {
    const engine = web();
    expect(engine.name).toBe('web');
    await withHandle(engine, app, async (handle) => {
      const { actions, pointerActions } = handle;
      const members = ['back', 'closeApp', 'flush', 'info', 'locate', 'measureViewportIntersection', 'navigate', 'observe', 'perform', 'performAt', 'openApp', 'reset', 'resize'] as const;
      expect(members.filter((member) => typeof handle[member] !== 'function')).toEqual([]);
      const hooks = (group: object | undefined) => Object.entries(group ?? {}).filter(([, value]) => typeof value === 'function').map(([name]) => name).toSorted();
      expect(hooks(handle.artifacts)).toEqual(['screenshot', 'startVideo', 'stopVideo']);
      expect(hooks(handle.keyboard)).toEqual(['press', 'type']);
      expect(hooks(handle.screens)).toEqual(['close', 'focus', 'list', 'open', 'title', 'url']);
      expect(hooks(handle.storage)).toEqual(['get', 'set']);
      expect(actions?.modifiers).toBe(true);
      expect(pointerActions?.kinds).toEqual(['tap', 'doubleTap', 'secondaryTap', 'longPress', 'hover', 'dragTo', 'swipe', 'swipeTo']);
    });
  });

  it('serves consecutive handles from one browser and survives a handle close', async () => {
    const engine = web();
    const worker = await startOn(engine, app);
    try {
      const first = await openHandle(worker);
      expect(await openHome(engine, first.handle, app)).toBe('Home');
      expect((await first.handle.observe({}, operation())).location).toBe(`${app.url}/`);
      const browser = chromiumOf(first.handle).cookieJar().root;
      await first.close();
      const second = await openHandle(worker);
      try {
        expect(await openHome(engine, second.handle, app)).toBe('Home');
        expect(chromiumOf(second.handle).cookieJar().root).toBe(browser);
      } finally {
        await second.close();
      }
    } finally {
      await worker.dispose(cleanup());
    }
  });

  it('starts a fresh worker after dispose and stays idempotent', async () => {
    const engine = web();
    const worker = await startOn(engine, app);
    const opened = await openHandle(worker);
    await openHome(engine, opened.handle, app);
    await opened.close();
    await opened.close();
    await worker.dispose(cleanup());
    await worker.dispose(cleanup());

    await withHandle(engine, app, async (handle) => {
      expect(await openHome(engine, handle, app)).toBe('Home');
    });
  });

  describe('on one shared browser, a fresh handle per test', () => {
    const engine = web();
    let worker: AnyWorker;

    async function inHandle(body: (handle: AnySurface) => Promise<void>): Promise<void> {
      const opened = await openHandle(worker);
      try {
        await body(opened.handle);
      } finally {
        await opened.close();
      }
    }

    beforeAll(async () => {
      worker = await startOn(engine, app);
    });

    afterAll(async () => {
      await worker.dispose(cleanup());
    });

    it('observes a semantic tree and locates by display value in one round trip', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app.url}/form` }, operation());

        const snapshot = await handle.observe({}, operation());
        expect(snapshot.root.ref.id).toBe('root');
        expect(snapshot.root.role).toBe('document');
        expect(snapshot.root.children?.length ?? 0).toBeGreaterThan(0);
        expect(snapshot.location).toBe(`${app.url}/form`);
        expect(snapshot.viewport).toEqual({ width: 1280, height: 720 });

        const alphas = await handle.locate({ kind: 'query', query: { kind: 'displayValue', value: { kind: 'string', value: 'alpha', exact: true } } },
          operation(),
        );
        expect(alphas.map((node) => node.value)).toEqual(['alpha', 'alpha']);
        const betas = await handle.locate({ kind: 'query', query: { kind: 'displayValue', value: { kind: 'string', value: 'beta', exact: true } } },
          operation(),
        );
        expect(betas).toHaveLength(1);
        await handle.perform(betas[0]!.ref, { kind: 'fill', value: 'gamma', sensitive: false }, operation());
        const gammas = await handle.locate({ kind: 'query', query: { kind: 'displayValue', value: { kind: 'string', value: 'gamma', exact: true } } },
          operation(),
        );
        expect(gammas.map((node) => node.name)).toEqual(['Second']);
      });
    });

    it('reports pressed and heading level, queries by them, and performs pointer actions on nodes and at points', async () => {
      await inHandle(async (handle) => {
        const op = () => operation();
        await handle.navigate({ url: `${app.url}/pointer` }, op());

        const snapshot = await handle.observe({}, op());
        const nodes = [...walk(snapshot.root)];
        const heading = nodes.find((node) => node.role === 'heading');
        expect(heading).toMatchObject({ name: 'Pointer', level: 2 });
        expect(nodes.find((node) => node.name === 'Mute')?.states).toMatchObject({ pressed: false });
        expect(nodes.filter((node) => node.role !== 'heading').every((node) => node.level === undefined)).toBe(true);

        const heading2: LocatorExpression = {
          kind: 'query',
          query: { kind: 'role', value: { kind: 'string', value: 'heading', exact: true }, level: 2 },
        };
        const heading1: LocatorExpression = {
          kind: 'query',
          query: { kind: 'role', value: { kind: 'string', value: 'heading', exact: true }, level: 1 },
        };
        expect((await handle.locate(heading2, op())).map((node) => node.name)).toEqual(['Pointer']);
        expect(await handle.locate(heading1, op())).toEqual([]);

        const pressed = (value: boolean): LocatorExpression => ({
          kind: 'query',
          query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, states: { pressed: value } },
        });
        expect(await handle.locate(pressed(true), op())).toEqual([]);
        const [mute] = await handle.locate(pressed(false), op());
        await handle.perform(mute!.ref, { kind: 'tap' }, op());
        expect((await handle.locate(pressed(true), op())).map((node) => node.name)).toEqual(['Mute']);

        const [menuTarget] = await handle.locate(selectorNode('#menu-target'), op());
        await handle.perform(menuTarget!.ref, { kind: 'secondaryTap' }, op());
        const [afterMenu] = await handle.locate(selectorNode('#menu-target'), op());
        expect(afterMenu?.text).toBe('context menu');

        expect(handle.pointerActions.kinds).toEqual(['tap', 'doubleTap', 'secondaryTap', 'longPress', 'hover', 'dragTo', 'swipe', 'swipeTo']);
        await handle.performAt({ x: 150, y: 350 }, { kind: 'tap' }, op());
        await handle.performAt({ x: 160, y: 360 }, { kind: 'doubleTap' }, op());
        await handle.performAt({ x: 170, y: 370 }, { kind: 'secondaryTap' }, op());
        await handle.performAt({ x: 180, y: 380 }, { kind: 'longPress', durationMs: 120 }, op());
        await handle.performAt({ x: 190, y: 390 }, { kind: 'hover' }, op());
        await handle.performAt({ x: 200, y: 400 }, { kind: 'dragTo', target: { x: 300, y: 450 } }, op());
        await handle.performAt({ x: 210, y: 410 }, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, op());
        await handle.performAt({ x: 220.6, y: 420.4 }, { kind: 'swipeTo', target: { x: 320.5, y: 460.5 } }, op());
        const [log] = await handle.locate(selectorNode('#log'), op());
        const lines = (log?.text ?? '').split('\n').filter((line) => line !== '');
        expect(lines).toContain('click:150,350');
        expect(lines.filter((line) => line.startsWith('dblclick:'))).toEqual(['dblclick:160,360']);
        expect(lines).toContain('contextmenu:170,370');
        expect(lines).toContain('mousedown:180,380');
        expect(lines).toContain('mouseup:180,380');
        expect(lines).toContain('mousedown:200,400');
        expect(lines).toContain('mouseup:300,450');
        expect(lines.some((line) => line.startsWith('wheel:210,410:') && Number(line.split(':')[2]) > 0)).toBe(true);
        expect(lines).toContain('mousedown:221,420');
        expect(lines).toContain('mouseup:321,461');
      });
    });

    it('keeps tree attributes bounded while node reads expose every attribute', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app.url}/` }, operation());

        const snapshot = await handle.observe({}, operation());
        const treeNodes = [...walk(snapshot.root)];
        expect(treeNodes.some((node) => node.attributes?.class === 'card active')).toBe(false);
        expect(treeNodes.some((node) => node.attributes?.readonly !== undefined)).toBe(false);
        expect(treeNodes.some((node) => node.attributes?.['data-extra'] !== undefined)).toBe(false);

        const [card] = await handle.locate(selectorNode('#class-card'),
          operation(),
        );
        expect(card?.attributes).toMatchObject({
          class: 'card active',
          'data-extra': 'node-only',
        });
        expect(card?.attributes?.readonly).toBeUndefined();
        const [readonly] = await handle.locate(selectorNode('#readonly'),
          operation(),
        );
        expect(readonly?.attributes?.readonly).toBe('');
      });
    });

    it('selects positionally among display-value matches and keeps composition honest', async () => {
      const shared: LocatorExpression = {
        kind: 'query',
        query: { kind: 'displayValue', value: { kind: 'string', value: 'shared', exact: true } },
      };
      const names = (nodes: readonly SemanticNode[]) => nodes.map((node) => node.name);
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app.url}/values` }, operation());

        expect(names(await handle.locate(shared, operation()))).toEqual(['First', 'Second', 'Third']);
        expect(names(await handle.locate({ kind: 'index', source: shared, index: 'first' }, operation()))).toEqual(['First']);
        expect(names(await handle.locate({ kind: 'index', source: shared, index: 1 }, operation()))).toEqual(['Second']);
        expect(names(await handle.locate({ kind: 'index', source: shared, index: 'last' }, operation()))).toEqual(['Third']);
        expect(await handle.locate({ kind: 'index', source: shared, index: 3 }, operation())).toEqual([]);

        const firstOfLast = await handle.locate({ kind: 'index', source: { kind: 'index', source: shared, index: 'last' }, index: 'first' },
          operation(),
        );
        expect(names(firstOfLast)).toEqual(['Third']);

        const withText = await handle.locate({ kind: 'filter', source: shared, hasText: { kind: 'string', value: 'shared', exact: false } },
          operation(),
        );
        expect(names(withText)).toEqual(['Third']);
        expect(
          await handle.locate({ kind: 'filter', source: shared, hasText: { kind: 'string', value: 'nowhere', exact: false } },
            operation(),
          ),
        ).toEqual([]);

        const lastWithText = await handle.locate({
            kind: 'filter',
            source: { kind: 'index', source: shared, index: 'last' },
            hasText: { kind: 'string', value: 'shared', exact: false },
          },
          operation(),
        );
        expect(names(lastWithText)).toEqual(['Third']);
        expect(
          await handle.locate({
              kind: 'filter',
              source: { kind: 'index', source: shared, index: 'first' },
              hasText: { kind: 'string', value: 'shared', exact: false },
            },
            operation(),
          ),
        ).toEqual([]);
        expect(
          await handle.locate({ kind: 'filter', source: { kind: 'index', source: shared, index: 'last' }, has: byRole('textbox') },
            operation(),
          ),
        ).toEqual([]);

        const [last] = await handle.locate({ kind: 'index', source: shared, index: 'last' }, operation());
        await handle.perform(last!.ref, { kind: 'fill', value: 'edited', sensitive: false }, operation());
        expect(names(await handle.locate(shared, operation()))).toEqual(['First', 'Second']);
        const edited: LocatorExpression = {
          kind: 'query',
          query: { kind: 'displayValue', value: { kind: 'string', value: 'edited', exact: true } },
        };
        expect(names(await handle.locate(edited, operation()))).toEqual(['Third']);

        const child: LocatorExpression = {
          kind: 'query',
          query: { kind: 'role', value: { kind: 'string', value: 'textbox', exact: true } },
          scope: shared,
        };
        await expect(handle.locate(child, operation())).rejects.toMatchObject({
          code: 'UNSUPPORTED_CAPABILITY',
          message: 'displayValue queries cannot scope child queries or serve as a has or hasNot filter in this engine',
        });
        await expect(
          handle.locate({ kind: 'filter', source: byRole('main'), has: shared }, operation()),
        ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      });
    });

    it('excludes hidden twins from a visible query, for every query kind and under an index', async () => {
      const query = (
        kind: 'text' | 'label' | 'placeholder' | 'displayValue' | 'testId' | 'role',
        value: string,
        visible: boolean,
      ): LocatorExpression => ({
        kind: 'query',
        query: { kind, value: { kind: 'string', value, exact: true }, ...(visible ? { visible: true } : {}) },
      });
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app.url}/twins` }, operation());

        const twins: Array<[Parameters<typeof query>[0], string]> = [
          ['text', 'No memories yet'],
          ['label', 'Memory search'],
          ['placeholder', 'Search memory...'],
          ['displayValue', 'alpha'],
          ['testId', 'memory-empty'],
        ];
        for (const [kind, value] of twins) {
          const all = await handle.locate(query(kind, value, false), operation());
          expect(all.map((node) => node.states?.hidden === true), `${kind} without visible`).toEqual([true, false]);
          const shown = await handle.locate(query(kind, value, true), operation());
          expect(shown, `${kind} with visible`).toHaveLength(1);
          expect(shown[0]?.states?.hidden).toBeUndefined();
          expect(shown[0]?.rect?.width ?? 0).toBeGreaterThan(0);
        }

        expect(await handle.locate(query('role', 'button', true), operation())).toHaveLength(3);

        const required = await handle.locate(query('label', 'Display name', false), operation());
        expect(required).toHaveLength(1);
        expect(required[0]?.name).toBe('Display name');
        const infix = await handle.locate(query('label', 'Team name', false), operation());
        expect(infix.map((node) => node.name)).toEqual(['Team name']);
        const mixed = await handle.locate(query('label', 'Mixed', false), operation());
        expect(mixed.map((node) => node.name)).toEqual(['Mixed']);
        expect(await handle.locate(query('label', 'Visible label', false), operation())).toEqual([]);
        expect(await handle.locate(query('label', 'Override', false), operation())).toHaveLength(1);
        expect(await handle.locate(query('label', 'Second label', false), operation())).toHaveLength(1);
        expect(await handle.locate(query('label', 'First label', false), operation())).toHaveLength(1);
        const labeledButton = await handle.locate(query('label', 'Run the check', false), operation());
        expect(labeledButton.map((node) => node.role)).toEqual(['button']);
        expect(await handle.locate(query('label', 'Score', false), operation())).toHaveLength(1);
        expect(await handle.locate(query('text', 'Display name*', false), operation())).toHaveLength(1);

        const displayName = (await handle.locate(query('label', 'Display name', false), operation()))[0]!;
        const insert = (await handle.locate(query('role', 'button', false), operation())).find(
          (node) => node.name === 'Insert a field',
        )!;
        await handle.perform(insert.ref, { kind: 'tap' }, operation());
        await handle.perform(displayName.ref, { kind: 'fill', value: 'pinned', sensitive: false }, operation());
        const after = await handle.locate(query('label', 'Display name', false), operation());
        expect(after.map((node) => node.value)).toEqual(['pinned']);
        const inserted = await handle.locate(query('label', 'Inserted', false), operation());
        expect(inserted.map((node) => node.value ?? '')).toEqual(['']);

        expect(await handle.locate(query('text', 'Decorative twin', false), operation())).toHaveLength(2);
        const decorative = await handle.locate(query('text', 'Decorative twin', true), operation());
        expect(decorative.map((node) => node.states?.hidden)).toEqual([undefined]);
        const spinner = await handle.locate(query('text', 'Decorative spinner', true), operation());
        expect(spinner.map((node) => [node.attributes?.['aria-hidden'], node.states?.hidden])).toEqual([['true', undefined]]);

        const firstAny = await handle.locate({ kind: 'index', source: query('text', 'No memories yet', false), index: 'first' },
          operation(),
        );
        expect(firstAny.map((node) => node.states?.hidden)).toEqual([true]);
        const firstShown = await handle.locate({ kind: 'index', source: query('text', 'No memories yet', true), index: 'first' },
          operation(),
        );
        expect(firstShown).toHaveLength(1);
        expect(firstShown[0]?.states?.hidden).toBeUndefined();

        const [search] = await handle.locate(query('placeholder', 'Search memory...', true), operation());
        await handle.perform(search!.ref, { kind: 'fill', value: 'launch', sensitive: false }, operation());
        const filled = await handle.locate(query('displayValue', 'launch', false), operation());
        expect(filled.map((node) => node.states?.hidden)).toEqual([undefined]);
      });
    });

    it('applies visible before an index, filter, or scope, so a hidden twin is never selected', async () => {
      const text = (value: string, visible: boolean): Extract<LocatorExpression, { kind: 'query' }> => ({
        kind: 'query',
        query: { kind: 'text', value: { kind: 'string', value, exact: true }, ...(visible ? { visible: true } : {}) },
      });
      const hidden = (nodes: readonly SemanticNode[]) => nodes.map((node) => node.states?.hidden);
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app.url}/twins` }, operation());
        const locate = (expression: LocatorExpression) => handle.locate(expression, operation());

        expect(hidden(await locate({ kind: 'index', source: text('Decorative twin', false), index: 'first' }))).toEqual([true]);
        expect(hidden(await locate({ kind: 'index', source: text('Decorative twin', true), index: 'first' }))).toEqual([undefined]);
        expect(hidden(await locate({ kind: 'index', source: text('Decorative twin', true), index: 0 }))).toEqual([undefined]);
        expect(await locate({ kind: 'index', source: text('Decorative twin', true), index: 1 })).toEqual([]);
        expect(hidden(await locate({ kind: 'index', source: text('Decorative twin', true), index: 'last' }))).toEqual([undefined]);

        const contents = await locate({ kind: 'index', source: text('Contents twin', true), index: 'first' });
        expect(contents.map((node) => [node.attributes?.['id'], node.states?.hidden])).toEqual([['contents-shown', undefined]]);
        expect(hidden(await locate({ kind: 'index', source: text('Contents twin', false), index: 'first' }))).toEqual([true]);

        const decorative = { kind: 'string', value: 'Decorative', exact: false } as const;
        expect(await locate({ kind: 'filter', source: text('Decorative twin', false), hasText: decorative })).toHaveLength(2);
        const filtered = await locate({ kind: 'filter', source: text('Decorative twin', true), hasText: decorative });
        expect(hidden(filtered)).toEqual([undefined]);

        const body: LocatorExpression = selectorNode('body');
        expect(await locate({ kind: 'filter', source: body, has: text('Decorative twin', true) })).toHaveLength(1);
        expect(await locate({ kind: 'filter', source: selectorNode('#live'), has: text('Decorative twin', true) })).toEqual([]);

        const panel = (visible: boolean): LocatorExpression => ({
          kind: 'query',
          query: { kind: 'testId', value: { kind: 'string', value: 'memory-panel', exact: true }, ...(visible ? { visible: true } : {}) },
        });
        expect(hidden(await locate({ ...text('Open', false), scope: panel(false) }))).toEqual([undefined, undefined]);
        const scoped = await locate({ ...text('Open', false), scope: panel(true) });
        expect(scoped).toHaveLength(1);
        const panels = await locate(panel(true));
        expect(hidden(panels)).toEqual([undefined]);
        await handle.perform(scoped[0]!.ref, { kind: 'tap' }, operation());
      });
    });

    it('takes a display-value position among shown matches when the query is visible', async () => {
      const alpha = (visible: boolean): LocatorExpression => ({
        kind: 'query',
        query: { kind: 'displayValue', value: { kind: 'string', value: 'alpha', exact: true }, ...(visible ? { visible: true } : {}) },
      });
      const hidden = (nodes: readonly SemanticNode[]) => nodes.map((node) => node.states?.hidden);
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app.url}/twins` }, operation());
        const locate = (expression: LocatorExpression) => handle.locate(expression, operation());

        expect(hidden(await locate({ kind: 'index', source: alpha(false), index: 'first' }))).toEqual([true]);
        expect(hidden(await locate({ kind: 'index', source: alpha(false), index: 1 }))).toEqual([undefined]);

        expect(hidden(await locate({ kind: 'index', source: alpha(true), index: 'first' }))).toEqual([undefined]);
        expect(hidden(await locate({ kind: 'index', source: alpha(true), index: 0 }))).toEqual([undefined]);
        expect(hidden(await locate({ kind: 'index', source: alpha(true), index: 'last' }))).toEqual([undefined]);
        expect(await locate({ kind: 'index', source: alpha(true), index: 1 })).toEqual([]);

        const filtered = await locate({
          kind: 'filter',
          source: { kind: 'index', source: alpha(true), index: 'first' },
          hasText: { kind: 'string', value: 'nothing here', exact: false },
        });
        expect(filtered).toEqual([]);

        const [first] = await locate({ kind: 'index', source: alpha(true), index: 'first' });
        await handle.perform(first!.ref, { kind: 'fill', value: 'launch', sensitive: false }, operation());
        expect(hidden(await locate(alpha(false)))).toEqual([true]);
        expect(
          hidden(await locate({ kind: 'query', query: { kind: 'displayValue', value: { kind: 'string', value: 'launch', exact: true } } })),
        ).toEqual([undefined]);
      });
    });

    it('keeps a node id across observations while its element lives, and reports it stale once it is gone', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app.url}/form` }, operation());
        const first = await handle.observe({}, operation());
        const textbox = [...walk(first.root)].find((node) => node.role === 'textbox');
        expect(textbox).toBeDefined();
        await handle.perform(textbox!.ref, { kind: 'fill', value: 'fresh', sensitive: false }, operation());

        const second = await handle.observe({}, operation());
        const again = [...walk(second.root)].find((node) => node.role === 'textbox');
        expect(again!.ref.id).toBe(textbox!.ref.id);
        await handle.perform(textbox!.ref, { kind: 'fill', value: 'late', sensitive: false }, operation());

        await handle.navigate({ url: `${app.url}/` }, operation());
        const third = await handle.observe({}, operation());
        expect([...walk(third.root)].some((node) => node.ref.id === textbox!.ref.id)).toBe(false);
        await expect(
          handle.perform(textbox!.ref, { kind: 'fill', value: 'gone', sensitive: false }, operation()),
        ).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
      });
    });

    it('reports a located ref stale once a second element matches it, and acts on neither', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app.url}/` }, operation());
        const page = await testPage(handle);
        const twins = [
          () => document.body.insertAdjacentHTML('beforeend', '<button onclick="taps++">Go</button>'),
          () => document.querySelector('#host')!.shadowRoot!.append(Object.assign(document.createElement('button'), { textContent: 'Go' })),
          () => document.querySelector('#bare')!.attachShadow({ mode: 'open' }).append(Object.assign(document.createElement('button'), { textContent: 'Go' })),
        ];
        for (const twin of twins) {
          await page.setContent('<script>window.taps = 0</script><button onclick="taps++">Go</button><div id="host"></div><div id="bare"></div>');
          await page.evaluate(() => document.querySelector('#host')!.attachShadow({ mode: 'open' }).append('shadow'));
          const [go] = await handle.locate(selectorNode('button'), operation());
          await page.evaluate(twin);

          await expect(handle.perform(go!.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({
            code: 'NODE_STALE',
            retryable: true,
          });
          expect(await page.evaluate(() => (window as unknown as { taps: number }).taps)).toBe(0);
        }
      });
    });

    it('reports a located ref stale once a property change makes a second element match it', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app.url}/` }, operation());
        const page = await testPage(handle);
        await page.setContent('<script>window.taps = 0</script><input type="checkbox" checked onclick="taps++"><input type="checkbox" id="late">');
        const checked: LocatorExpression = { kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'checkbox', exact: true }, states: { checked: true } } };
        const [box] = await handle.locate(checked, operation());
        await page.evaluate(() => {
          (document.querySelector('#late') as HTMLInputElement).checked = true;
        });

        await expect(handle.perform(box!.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
        expect(await page.evaluate(() => (window as unknown as { taps: number }).taps)).toBe(0);
      });
    });

    it('reports a drag whose drop target turns ambiguous after the press as possibly committed', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app.url}/` }, operation());
        const page = await testPage(handle);
        await page.setContent(`
          <script>window.downs = 0</script>
          <button onmousedown="downs++; document.body.insertAdjacentHTML('beforeend', '<div role=region>Drop</div>')">Card</button>
          <div role="region">Drop</div>`);
        const [card] = await handle.locate(byRole('button'), operation());
        const [zone] = await handle.locate(byRole('region'), operation());

        await expect(
          handle.perform(card!.ref, { kind: 'dragTo', target: zone!.ref }, operation()),
        ).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false });
        expect(await page.evaluate(() => (window as unknown as { downs: number }).downs)).toBe(1);
      });
    });

    it('mints one root id that survives navigation, and swipes the viewport when it is the target', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app.url}/form` }, operation());
        const first = await handle.observe({}, operation());
        expect(first.root.ref.id).toBe('root');
        expect(first.root.name).toBe('Fixture Form');
        expect([...walk(first.root)].slice(1).every((node) => /^n\d+$/.test(node.ref.id))).toBe(true);

        await handle.navigate({ url: `${app.url}/` }, operation());
        const second = await handle.observe({}, operation());
        expect(second.root.ref.id).toBe('root');
        expect(second.root.name).toBe('Fixture Home');
        expect(second.location).toBe(`${app.url}/`);

        const page = await testPage(handle);
        await page.setContent('<div style="height: 5000px">tall</div>');
        await handle.perform(first.root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
        await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
        expect(await page.evaluate(() => window.scrollY)).toBe(360);
        await handle.perform(first.root.ref, { kind: 'swipe', direction: 'up', distance: 0.8, durationMs: 150 }, operation());
        await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
      });
    });

    it('swipes the scroll container under the viewport centre by a share of that container, in the document and inside a shadow root', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app.url}/` }, operation());
        const page = await testPage(handle);
        await page.setContent(`
          <body style="margin: 0; height: 3000px">
            <div id="pane" style="position: fixed; top: 200px; left: 0; right: 0; height: 300px; overflow: auto">
              <div style="height: 3000px"></div>
            </div>
          </body>`);
        const offsets = () => page.evaluate(() => [document.querySelector('#pane')?.scrollTop ?? -1, window.scrollY]);
        const swipe = { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 } as const;
        const observation = await handle.observe({}, operation());
        await handle.perform(observation.root.ref, swipe, operation());
        await expect.poll(offsets).toEqual([150, 0]);

        await page.setContent(`<body style="margin: 0; height: 3000px"><div id="host"></div></body>`);
        await page.evaluate(() => {
          const root = document.querySelector('#host')?.attachShadow({ mode: 'open' });
          if (root !== undefined) root.innerHTML = '<div id="pane" style="position: fixed; top: 200px; left: 0; right: 0; height: 300px; overflow: auto"><div style="height: 3000px"></div></div>';
        });
        const shadowOffsets = () => page.evaluate(() => [document.querySelector('#host')?.shadowRoot?.querySelector('#pane')?.scrollTop ?? -1, window.scrollY]);
        const again = await handle.observe({}, operation());
        await handle.perform(again.root.ref, swipe, operation());
        await expect.poll(shadowOffsets).toEqual([150, 0]);

        await page.setContent(`<!DOCTYPE html>
          <html style="overflow: hidden">
            <body style="margin: 250px 0 0; height: 300px; overflow: auto"><div style="height: 3000px"></div></body>
          </html>`);
        const bodyOffsets = () => page.evaluate(() => [document.body.scrollTop, window.scrollY]);
        const body = await handle.observe({}, operation());
        await handle.perform(body.root.ref, swipe, operation());
        await expect.poll(bodyOffsets).toEqual([150, 0]);

        await page.setContent(`<!DOCTYPE html>
          <html style="overflow-x: clip">
            <body style="margin: 250px 0 0; height: 300px; overflow: auto"><div style="height: 3000px"></div></body>
          </html>`);
        const clipped = await handle.observe({}, operation());
        await handle.perform(clipped.root.ref, swipe, operation());
        await expect.poll(bodyOffsets).toEqual([150, 0]);

        await page.setContent(`
          <body style="margin: 0; height: 3000px">
            <div id="pane" style="position: fixed; top: 200px; left: 0; right: 0; height: 300px; overflow: auto">
              <div style="height: 3000px"></div>
            </div>
          </body>`);
        const short = await handle.observe({}, operation());
        await handle.perform(short.root.ref, { ...swipe, distance: 0.001 }, operation());
        await expect.poll(offsets).toEqual([1, 0]);
      });
    });

    it('swipes the viewport by its own size when the pane under the centre is at its end, unless the pane stops the scroll from chaining, in either text direction, writing mode, or flex order', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app.url}/` }, operation());
        const page = await testPage(handle);
        const swipe = { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 } as const;
        const atEnd = async (overscroll: string) => {
          await page.setContent(`
            <body style="margin: 0; height: 5000px">
              <div id="pane" style="position: fixed; top: 310px; left: 0; right: 0; height: 100px; overflow: auto; overscroll-behavior: ${overscroll}">
                <div style="height: 1000px"></div>
              </div>
            </body>`);
          await page.evaluate(() => {
            window.scrollTo(0, 0);
            const pane = document.querySelector('#pane');
            if (pane !== null) pane.scrollTop = pane.scrollHeight;
          });
          return handle.observe({}, operation());
        };

        const chained = await atEnd('auto');
        await handle.perform(chained.root.ref, swipe, operation());
        await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(360);

        const contained = await atEnd('contain');
        await handle.perform(contained.root.ref, swipe, operation());
        await expect.poll(() => page.evaluate(() => [document.querySelector('#pane')?.scrollTop ?? -1, window.scrollY])).toEqual([900, 0]);

        await page.setContent(`
          <body style="margin: 0">
            <div id="pane" dir="rtl" style="position: fixed; top: 0; left: 340px; width: 600px; height: 720px; overflow: auto">
              <div style="width: 3000px; height: 10px"></div>
            </div>
          </body>`);
        const rtl = await handle.observe({}, operation());
        await handle.perform(rtl.root.ref, { ...swipe, direction: 'left' }, operation());
        await expect.poll(() => page.evaluate(() => document.querySelector('#pane')?.scrollLeft)).toBe(-300);

        await page.setContent(`
          <body style="margin: 0">
            <div id="pane" style="position: fixed; top: 0; left: 340px; width: 600px; height: 720px; overflow: auto; writing-mode: vertical-rl">
              <div style="width: 3000px; height: 10px"></div>
            </div>
          </body>`);
        const verticalText = await handle.observe({}, operation());
        await handle.perform(verticalText.root.ref, { ...swipe, direction: 'left' }, operation());
        await expect.poll(() => page.evaluate(() => document.querySelector('#pane')?.scrollLeft)).toBe(-300);

        await page.setContent(`
          <body style="margin: 0">
            <div id="pane" style="position: fixed; top: 310px; left: 0; right: 0; height: 100px; overflow: auto; display: flex; flex-direction: column-reverse">
              <div style="flex: 0 0 1000px"></div>
            </div>
          </body>`);
        const feed = await handle.observe({}, operation());
        await handle.perform(feed.root.ref, { ...swipe, direction: 'up' }, operation());
        await expect.poll(() => page.evaluate(() => document.querySelector('#pane')?.scrollTop)).toBe(-50);
      });
    });

    it('refuses to swipe a node with no box even when its child is under aim', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app.url}/` }, operation());
        const page = await testPage(handle);
        await page.setContent(`
          <body style="margin: 0"><ul aria-label="Feed" style="display: contents"><li style="display: block; height: 400px">Item</li></ul></body>`);
        const [feed] = await handle.locate(byRole('list'), operation());
        await expect(
          handle.perform(feed!.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation()),
        ).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
      });
    });

    it('walks through a display:contents element to the fields it lays out', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app.url}/contents` }, operation());
        const snapshot = await handle.observe({}, operation());
        const fields = [...walk(snapshot.root)].filter((node) => node.role === 'textbox').map((node) => node.name);
        expect(fields).toEqual(['Email', 'First name']);
      });
    });

    it('masks a password inside a closed shadow root in artifact screenshots', async () => {
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app.url}/closed-login` }, operation());
        const snapshot = await handle.observe({}, operation());
        const nodes = [...walk(snapshot.root)];
        const user = nodes.find((node) => node.role === 'textbox' && node.name === 'User');
        const password = nodes.find((node) => node.states?.secure === true);
        expect(user?.rect).toBeDefined();
        expect(password?.rect).toBeDefined();
        await handle.perform(password!.ref, { kind: 'fill', value: 'hunter2', sensitive: true }, operation());

        const image = decodePng(await blobBytes(handle.artifacts.screenshot({}, operation())));
        const centre = (rect: NonNullable<SemanticNode['rect']>) =>
          [Math.round(rect.x + rect.width / 2), Math.round(rect.y + rect.height / 2)] as const;
        const [px, py] = centre(password!.rect!);
        const [ux, uy] = centre(user!.rect!);
        expect(image.pixelAt(px, py).slice(0, 3)).toEqual([0, 0, 0]);
        expect(image.pixelAt(ux, uy).slice(0, 3)).toEqual([255, 255, 255]);
      });
    });

    it('masks a password inside an iframe in artifact screenshots and observed pixels', async () => {
      const field = 'position:absolute;left:20px;width:160px;height:40px;border:0;padding:0;background:#f00;color:#f00';
      const frame = `<body style="margin:0"><input type="password" value="hunter2" style="${field};top:20px"><input value="plain" style="${field};top:100px"></body>`;
      await inHandle(async (handle) => {
        await handle.navigate({ url: `${app.url}/` }, operation());
        const page = await testPage(handle);
        await page.setContent(
          `<body style="margin:0"><iframe srcdoc='${frame}' style="position:absolute;left:0;top:0;width:400px;height:200px;border:0"></iframe></body>`,
        );

        const shot = decodePng(await blobBytes(handle.artifacts.screenshot({}, operation())));
        expect(shot.pixelAt(100, 40).slice(0, 3)).toEqual([0, 0, 0]);
        expect(shot.pixelAt(100, 120).slice(0, 3)).toEqual([255, 0, 0]);

        const observed = await handle.observe({ pixels: true }, operation());
        expect(observed.maskedRegionCount).toBeGreaterThanOrEqual(1);
        const pixels = decodePng(observed.pixels!.data);
        expect(pixels.pixelAt(100, 40).slice(0, 3)).toEqual([0, 0, 0]);
        expect(pixels.pixelAt(100, 120).slice(0, 3)).toEqual([255, 0, 0]);
      });
    });
  });

  it('reports an unopened page as INVALID_STATE, never as a missing node', async () => {
    const engine = web();
    await withHandle(engine, app, async (handle) => {
      await expect(handle.observe({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    });
  });

  it('opens a second handle beside a running one and keeps the first intact', async () => {
    const engine = web();
    const worker = await startOn(engine, app);
    try {
      const first = await openHandle(worker);
      await first.handle.navigate({ url: `${app.url}/form` }, operation());
      const second = await openHandle(worker);
      expect(chromiumOf(second.handle).cookieJar().browserContextId).not.toBe(chromiumOf(first.handle).cookieJar().browserContextId);
      expect(await openHome(engine, second.handle, app)).toBe('Home');
      await second.close();
      expect((await first.handle.observe({}, operation())).location).toBe(`${app.url}/form`);
      await first.close();
    } finally {
      await worker.dispose(cleanup());
    }
  });

  it('reports a page\'s events and a dialog no step took to the handle it happened on, the dialog once, at flush', async () => {
    const engine = web();
    const worker = await startOn(engine, app);
    try {
      const first = await openHandle(worker);
      const second = await openHandle(worker);
      await openHome(engine, first.handle, app);
      await openHome(engine, second.handle, app);
      await (await testPage(first.handle)).evaluate(() => {
        console.warn('from the first');
        setTimeout(() => alert('nobody handles this'), 0);
      });
      await expect.poll(async () => {
        await first.handle.flush(operation());
        return first.errors.length;
      }, { timeout: 5_000 }).toBe(1);
      expect(first.errors).toEqual([expect.objectContaining({ code: 'INVALID_STATE', message: 'unhandled alert dialog: nobody handles this' })]);
      expect(first.events).toContainEqual(expect.objectContaining({ type: 'console', level: 'warning', text: 'from the first' }));
      await first.handle.flush(operation());
      expect(first.errors).toHaveLength(1);
      expect(await openHome(engine, first.handle, app)).toBe('Home');
      await second.handle.flush(operation());
      expect(second.errors).toEqual([]);
      expect(second.events.filter((event) => event.type === 'console')).toEqual([]);
      await second.close();
      await first.close();
    } finally {
      await worker.dispose(cleanup());
    }
  });

  it('treats a second dispose of a handle or a worker, and a worker disposed with a handle open, as no-ops', async () => {
    const engine = web();
    const worker = await startOn(engine, app);
    const unused = await openHandle(worker);
    await expect(unused.close()).resolves.toBeUndefined();
    await expect(unused.close()).resolves.toBeUndefined();
    const open = await openHandle(worker);
    expect(await openHome(engine, open.handle, app)).toBe('Home');
    await expect(worker.dispose(cleanup())).resolves.toBeUndefined();
    await expect(worker.dispose(cleanup())).resolves.toBeUndefined();
    await expect(open.close()).resolves.toBeUndefined();
  });

  it('stops waiting on a handle dispose once its budget is aborted, and recovers on the next handle', async () => {
    const engine = web();
    const worker = await startOn(engine, app);
    try {
      const first = await openHandle(worker);
      expect(await openHome(engine, first.handle, app)).toBe('Home');
      await expect(first.handle.dispose({ signal: AbortSignal.abort() })).resolves.toBeUndefined();
      const second = await openHandle(worker);
      try {
        expect(await openHome(engine, second.handle, app)).toBe('Home');
      } finally {
        await second.close();
      }
    } finally {
      await worker.dispose(cleanup());
    }
  });

  it('cancels an in-flight operation when its signal aborts', async () => {
    const engine = web();
    await withHandle(engine, app, async (handle) => {
      const controller = new AbortController();
      const started = Date.now();
      const pending = handle.navigate({ url: `${app.url}/slow` }, operation(controller.signal));
      setTimeout(() => controller.abort(), 100);
      await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(Date.now() - started).toBeLessThan(3_000);
    });
  });

  it('round-trips persisted state through storage get and set, and reset drops it', async () => {
    const engine = web();
    await withHandle(engine, app, async (handle) => {
      const token = async (): Promise<string> => {
        const [heading] = await handle.locate(byRole('heading'), operation());
        return heading?.name ?? '';
      };
      await handle.navigate({ url: `${app.url}/state?set=abc` }, operation());
      expect(await token()).toBe('abc');
      const state = await handle.storage!.get(operation());
      expect(state.data.type).toBe('application/json');
      expect(JSON.parse(await state.data.text())).toMatchObject({ format: 'playwright-storage-state', version: 2 });

      await handle.reset(operation());
      await handle.navigate({ url: `${app.url}/state` }, operation());
      expect(await token()).toBe('none');

      await handle.storage!.set(state, operation());
      await handle.navigate({ url: `${app.url}/state` }, operation());
      expect(await token()).toBe('abc');

      await handle.openApp({ restart: true }, operation());
      expect((await handle.observe({}, operation())).location).toBe(`${app.url}/`);
      await handle.navigate({ url: `${app.url}/state` }, operation());
      expect(await token()).toBe('abc');

      await expect(
        handle.storage!.set({ data: new Blob([JSON.stringify({ format: 'playwright-storage-state', version: 1, state: '/etc/passwd' })]) }, operation()),
      ).rejects.toMatchObject({ code: 'SESSION_INVALID' });
      await expect(handle.storage!.set({ data: new Blob(['not json']) }, operation())).rejects.toMatchObject({ code: 'SESSION_INVALID' });
    });
  });

  it('refuses a malformed cookie, origin, or IndexedDB database before it replaces the live context', async () => {
    const engine = web();
    await withHandle(engine, app, async (handle) => {
      await handle.navigate({ url: `${app.url}/state?set=kept` }, operation());
      const malformed = (state: object) => ({ data: new Blob([JSON.stringify({ format: 'playwright-storage-state', version: 1, state })]) });
      for (const state of [
        { cookies: [null], origins: [] },
        { cookies: [{ name: 'a', value: 'b', domain: 'localhost' }], origins: [] },
        { cookies: [], origins: [{ origin: 'http://localhost', localStorage: [null] }] },
        { cookies: [], origins: [{ origin: 'https://example.com', localStorage: [], indexedDB: [{}] }] },
        { cookies: [], origins: [{ origin: 'https://example.com', localStorage: [], indexedDB: [{ name: 'db', version: 1, stores: [{ name: 's', autoIncrement: false, records: [null], indexes: [] }] }] }] },
      ]) {
        await expect(handle.storage!.set(malformed(state), operation())).rejects.toMatchObject({ code: 'SESSION_INVALID' });
      }
      expect(JSON.parse(await (await handle.storage!.get(operation())).data.text())).toMatchObject({ format: 'playwright-storage-state', version: 2 });
      await handle.navigate({ url: `${app.url}/state` }, operation());
      const [heading] = await handle.locate(byRole('heading'), operation());
      expect(heading?.name).toBe('kept');
    });
  });

  it('keeps the live page, cookies and storage when Chromium rejects a restore', async () => {
    const engine = web();
    await withHandle(engine, app, async (handle) => {
      await handle.navigate({ url: `${app.url}/state?set=kept` }, operation());
      const page = await testPage(handle);
      const original = chromiumOf(handle).target(undefined).page;
      await page.evaluate(() => {
        document.cookie = 'user=alice';
        sessionStorage.setItem('draft', 'unsaved');
      });
      const saved = await handle.storage!.get(operation());
      const origin = { origin: app.url, localStorage: [] };
      const cookie = { name: 'user', value: 'private-value', domain: 'localhost', path: '/' };
      for (const state of [
        { cookies: [], origins: [{ ...origin, indexedDB: [{ name: 'private-value', version: 0, stores: [] }] }] },
        { cookies: [], origins: [{ ...origin, opfs: [{}] }] },
        { cookies: [{ ...cookie, expires: -5 }], origins: [] },
        { cookies: [cookie], origins: [{ origin: 'invalid-private-value', localStorage: [] }] },
      ]) {
        const data = new Blob([JSON.stringify({ format: 'playwright-storage-state', version: 1, state })]);
        const restore = handle.storage!.set({ data }, operation());
        await expect(restore).rejects.toMatchObject({
          name: 'ConfigurationError', code: 'SESSION_INVALID', message: expect.not.stringContaining('private-value'),
        });
        await expect(restore).rejects.not.toHaveProperty('cause');
        expect(chromiumOf(handle).target(undefined).page).toBe(original);
        expect(await page.evaluate(() => [document.cookie, localStorage.getItem('token'), sessionStorage.getItem('draft')]))
          .toEqual(['user=alice', 'kept', 'unsaved']);
        expect(await (await handle.storage!.get(operation())).data.text()).toBe(await saved.data.text());
        expect((await original.connection.root.send('Target.getBrowserContexts')).browserContextIds).toEqual([original.browserContextId]);
      }
      await handle.storage!.set(saved, operation());
      expect(original.isClosed()).toBe(true);
    });
  });

  it('keeps the page usable when the provider refuses a second context and still allows reset', async () => {
    const engine = web();
    await withHandle(engine, app, async (handle) => {
      await handle.navigate({ url: `${app.url}/state?set=kept` }, operation());
      const page = await testPage(handle);
      const original = chromiumOf(handle).target(undefined).page;
      const { connection } = original;
      const send = connection.send.bind(connection);
      const limited = vi.spyOn(connection, 'send').mockImplementation(async (method, params, session) => {
        if (method === 'Target.createBrowserContext' && (await connection.root.send('Target.getBrowserContexts')).browserContextIds.length > 0) {
          throw new Error('context limit');
        }
        return send(method, params, session);
      });
      try {
        const saved = await handle.storage!.get(operation());
        await expect(handle.storage!.set(saved, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
        expect(chromiumOf(handle).target(undefined).page).toBe(original);
        expect(await page.evaluate(() => localStorage.getItem('token'))).toBe('kept');
        await handle.reset(operation());
        expect(original.isClosed()).toBe(true);
      } finally {
        limited.mockRestore();
      }
    });
  });

  it('renders at deviceScaleFactor: screen.screenshot() is at device pixels, the observation at CSS pixels', async () => {
    const engine = web({ viewport: { width: 400, height: 300 }, deviceScaleFactor: 2 });
    await withHandle(engine, app, async (handle) => {
      await handle.navigate({ url: `${app.url}/form` }, operation());
      expect(await (await testPage(handle)).evaluate(() => devicePixelRatio)).toBe(2);

      expect(decodePng(await blobBytes(handle.artifacts.screenshot({}, operation())))).toMatchObject({ width: 800, height: 600 });

      const snapshot = await handle.observe({ pixels: true }, operation());
      expect(snapshot.viewport).toEqual({ width: 400, height: 300 });
      expect(snapshot.pixels).toMatchObject({ data: expect.any(Uint8Array), mediaType: 'image/png' });
      expect(decodePng(snapshot.pixels!.data)).toMatchObject({ width: 400, height: 300 });
    });
  });

  it('keeps deviceScaleFactor on the contexts that replace the first: a state reset and a session restore', async () => {
    const engine = web({ viewport: { width: 400, height: 300 }, deviceScaleFactor: 2 });
    await withHandle(engine, app, async (handle) => {
      const ratio = async (): Promise<number> => (await testPage(handle)).evaluate(() => devicePixelRatio);
      await handle.navigate({ url: `${app.url}/form` }, operation());
      const state = await handle.storage!.get(operation());

      await handle.reset(operation());
      await handle.navigate({ url: `${app.url}/form` }, operation());
      expect(await ratio()).toBe(2);

      await handle.storage!.set(state, operation());
      await handle.navigate({ url: `${app.url}/form` }, operation());
      expect(await ratio()).toBe(2);
    });
  });

  it('follows the window under viewport: null, reports the measured size, and swipes by it', async () => {
    const engine = web({ viewport: null });
    await withHandle(engine, app, async (handle) => {
      await handle.navigate({ url: `${app.url}/form` }, operation());
      const page = await testPage(handle);
      expect(chromiumOf(handle).settings.viewport).toBeNull();
      const measured = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      expect(measured.width).toBeGreaterThan(0);
      const snapshot = await handle.observe({ pixels: true }, operation());
      expect(snapshot.viewport).toEqual(measured);
      expect(snapshot.pixels).toBeDefined();

      await page.setContent('<div style="height: 5000px">tall</div>');
      await handle.perform(snapshot.root.ref, { kind: 'swipe', direction: 'down', distance: 0.5, durationMs: 400 }, operation());
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
      expect(await page.evaluate(() => window.scrollY)).toBe(Math.round(measured.height / 2));
    });
  });

  it('reports the configured test-id attribute as testId, on observed and located nodes alike', async () => {
    const engine = web({ testIdAttribute: 'data-qa' });
    const byTestId = (value: string): LocatorExpression => ({
      kind: 'query',
      query: { kind: 'testId', value: { kind: 'string', value, exact: true } },
    });
    await withHandle(engine, app, async (handle) => {
      await handle.navigate({ url: `${app.url}/` }, operation());
      await (await testPage(handle)).setContent(
        '<button data-qa="go">Go</button><button data-testid="stop">Stop</button>',
      );
      const observed = [...walk((await handle.observe({}, operation())).root)];
      const go = observed.find((node) => node.name === 'Go');
      const stop = observed.find((node) => node.name === 'Stop');
      expect(go?.testId).toBe('go');
      expect(stop?.testId).toBeUndefined();
      expect(go?.attributes?.['data-qa']).toBeUndefined();

      const located = await handle.locate(byTestId('go'), operation());
      expect(located.map((node) => node.testId)).toEqual(['go']);
      expect(await handle.locate(byTestId('stop'), operation())).toEqual([]);
    });
  });

  it('starts masked attempt video on the app document and keeps the last paint before stop', async () => {
    const engine = web({ screencast: { maskFields: true } });
    await withHandle(engine, app, async (handle) => {
      const page = await testPage(handle);
      expect(page.url()).toBe('about:blank');
      await handle.artifacts.startVideo!(operation());
      await handle.navigate({ url: `${app.url}/form` }, operation());
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('input')!).opacity)).toBe('0');
      await page.evaluate(() => { document.body.style.background = 'black'; });
      const [segment] = videoFiles(await handle.artifacts.stopVideo!(operation()));
      expect((await videoFrame(page, Buffer.from(await segment!.data.arrayBuffer()))).inked).toBeGreaterThan(0.95);
    });
  });

  it.each(['retry', 'stop'])('keeps a masked attempt video on %s after the first document commits but load times out', async (action) => {
    const engine = web({
      screencast: { maskFields: true },
      initScripts: [() => { if (location.pathname === '/') new Image().src = '/slow'; }],
    });
    await withHandle(engine, app, async (handle) => {
      await handle.artifacts.startVideo!(operation());
      await expect(handle.navigate({ url: app.url, options: { waitUntil: 'load' } }, call({ timeoutMs: 2_000 }))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      const page = await testPage(handle);
      expect(await page.evaluate(() => document.title)).toBe('Fixture Home');
      if (action === 'retry') await handle.navigate({ url: `${app.url}/form` }, operation());
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('input')!).opacity)).toBe(action === 'retry' ? '0' : '1');
      await page.evaluate(() => {
        document.body.innerHTML = '<input style="width:100%;height:100px;background:black">';
        document.body.style.background = 'linear-gradient(white 75%, black 75%) fixed';
      });
      const segments = videoFiles(await handle.artifacts.stopVideo!(operation()));
      expect(segments).toHaveLength(1);
      expect((await videoFrame(page, Buffer.from(await segments[0]!.data.arrayBuffer()))).inked).toBeCloseTo(0.25, 2);
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('input')!).opacity)).toBe('1');
    });
  });

  it('allows a fresh recording while a timed-out mask installation reply is still pending', async () => {
    const engine = web({ screencast: { maskFields: true } });
    await withHandle(engine, app, async (handle) => {
      await openHome(engine, handle, app);
      const page = await testPage(handle);
      const { connection } = chromiumOf(handle).target(undefined).page;
      const send = connection.send.bind(connection);
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let stalled = false;
      using spy = vi.spyOn(connection, 'send');
      spy.mockImplementation(async (method, params, session) => {
        const reply = await send(method, params, session);
        if (method === 'Runtime.evaluate' && !stalled) {
          stalled = true;
          await held;
        }
        return reply;
      });
      try {
        await expect(handle.artifacts.startVideo!(operation())).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
        expect(await page.evaluate(() => document.adoptedStyleSheets.length)).toBe(0);
        await handle.artifacts.startVideo!(operation());
      } finally {
        release();
      }
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('input')!).opacity)).toBe('0');
      await expect(handle.artifacts.stopVideo!(operation())).resolves.toHaveLength(1);
      expect(await page.evaluate(() => document.adoptedStyleSheets.length)).toBe(0);
    });
  });

  it.each(['retry', 'restart'])('keeps an interrupted masked stop separate from a fresh recording on %s', async (action) => {
    const engine = web({ screencast: { maskFields: true } });
    await withHandle(engine, app, async (handle) => {
      await openHome(engine, handle, app);
      const page = await testPage(handle);
      await page.setContent('<body style="background:linear-gradient(white 75%, black 75%) fixed"><input style="background:black;width:100%;height:80px">');
      await handle.artifacts.startVideo!(operation());
      const cancel = new AbortController();
      const { connection } = chromiumOf(handle).target(undefined).page;
      const send = connection.send.bind(connection);
      using spy = vi.spyOn(connection, 'send');
      spy.mockImplementation(async (method, params, session) => {
        const reply = await send(method, params, session);
        if (method === 'Runtime.callFunctionOn' && (params as { arguments?: { value?: unknown }[] }).arguments?.[0]?.value === true) cancel.abort();
        return reply;
      });
      const interrupted = handle.artifacts.stopVideo!(operation(cancel.signal));
      await expect(interrupted).rejects.toMatchObject({ code: 'CANCELLED' });
      await expect(interrupted).rejects.toHaveProperty('videoDiscarded', false);
      if (action === 'restart') {
        await page.evaluate(() => { document.body.style.background = 'linear-gradient(white 50%, black 50%) fixed'; });
        await handle.artifacts.startVideo!(operation());
      }
      const clips = videoFiles(await handle.artifacts.stopVideo!(operation()));
      expect(clips).toHaveLength(1);
      expect((await videoFrame(page, Buffer.from(await clips[0]!.data.arrayBuffer()))).inked).toBeCloseTo(action === 'restart' ? 0.5 : 0.25, 2);
      await expect(handle.artifacts.stopVideo!(operation())).resolves.toEqual([]);
    });
  });

  it('restores the page when masked startup is cancelled during the first screenshot', async () => {
    const engine = web({ screencast: { maskFields: true } });
    await withHandle(engine, app, async (handle) => {
      await openHome(engine, handle, app);
      const page = await testPage(handle);
      const cancel = new AbortController();
      const { connection } = chromiumOf(handle).target(undefined).page;
      const send = connection.send.bind(connection);
      using spy = vi.spyOn(connection, 'send');
      spy.mockImplementation((method, params, session) => {
        const result = send(method, params, session);
        if (method === 'Page.captureScreenshot') cancel.abort();
        return result;
      });
      await expect(handle.artifacts.startVideo!(operation(cancel.signal))).rejects.toMatchObject({ code: 'CANCELLED' });
      await expect.poll(() => page.evaluate(() => document.adoptedStyleSheets.length)).toBe(0);
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('input')!).opacity)).toBe('1');
      await handle.artifacts.startVideo!(operation());
      await expect(handle.artifacts.stopVideo!(operation())).resolves.toHaveLength(1);
      expect(existsSync(path.join(handle.dir, 'video.webm'))).toBe(false);
    });
  });

  it('recovers the masked final view when stop is cancelled after a navigation timeout', async () => {
    const engine = web({
      screencast: { maskFields: true },
      initScripts: [() => { if (location.pathname === '/') new Image().src = '/slow'; }],
    });
    await withHandle(engine, app, async (handle) => {
      await handle.artifacts.startVideo!(operation());
      await expect(handle.navigate({ url: app.url, options: { waitUntil: 'load' } }, call({ timeoutMs: 2_000 }))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
      const page = await testPage(handle);
      await page.setContent('<body style="background:linear-gradient(white 75%, black 75%) fixed"><input style="background:black;width:100%;height:80px">');
      const cancel = new AbortController();
      const { connection } = chromiumOf(handle).target(undefined).page;
      const send = connection.send.bind(connection);
      using spy = vi.spyOn(connection, 'send');
      spy.mockImplementation((method, params, session) => {
        const result = send(method, params, session);
        if (method === 'Page.captureScreenshot') cancel.abort();
        return result;
      });
      const interrupted = handle.artifacts.stopVideo!(operation(cancel.signal));
      await expect(interrupted).rejects.toMatchObject({ code: 'CANCELLED' });
      await expect(interrupted).rejects.toHaveProperty('videoDiscarded', false);
      const clips = videoFiles(await handle.artifacts.stopVideo!(operation()));
      expect(clips).toHaveLength(1);
      expect((await videoFrame(page, Buffer.from(await clips[0]!.data.arrayBuffer()))).inked).toBeCloseTo(0.25, 2);
      await expect(handle.artifacts.stopVideo!(operation())).resolves.toEqual([]);
      expect(await page.evaluate(() => document.adoptedStyleSheets.length)).toBe(0);
      await handle.artifacts.startVideo!(operation());
      expect(await page.evaluate(() => document.adoptedStyleSheets.length)).toBe(1);
      await expect(handle.artifacts.stopVideo!(operation())).resolves.toHaveLength(1);
      expect(await page.evaluate(() => document.adoptedStyleSheets.length)).toBe(0);
    });
  });

  it('hides moving and newly inserted controls until recording stops, including a password reveal', async () => {
    const screencast = { maskFields: true };
    const engine = web({ screencast, viewport: { width: 384, height: 256 } });
    screencast.maskFields = false;
    await withHandle(engine, app, async (handle) => {
      await openHome(engine, handle, app);
      const page = await testPage(handle);
      await page.setContent(`
        <label><input type="password" value="synthetic" style="transition: all 1s"></label><span hidden></span><i
          style="display: inline-block; width: 72px; margin-left: -30px; color: white">show</i>
      `);
      await page.evaluate(() => {
        document.querySelector('i')!.addEventListener('click', () => { document.querySelector('input')!.type = 'text'; });
      });
      await waitForPaint(handle);
      await expect(handle.artifacts.startVideo!(operation())).resolves.toBeUndefined();
      const reveal = await page.evaluate(() => {
        const { x, y, height } = document.querySelector('i')!.getBoundingClientRect();
        return { x: x + 15, y: y + height / 2 };
      });
      await handle.performAt(reveal, { kind: 'tap' }, operation());
      expect(await page.evaluate(() => document.querySelector('input')!.type)).toBe('text');
      const hidden = await page.evaluate(async () => {
        const field = document.querySelector('input')!;
        document.body.append(document.createElement('textarea'), document.createElement('select'));
        document.body.style.background = 'linear-gradient(white 75%, black 75%) fixed';
        await field.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(150px)' }], 600).finished;
        document.body.style.background = 'white';
        return [...document.querySelectorAll('input,textarea,select')].map(el => getComputedStyle(el).opacity);
      });
      expect(hidden).toEqual(['0', '0', '0']);
      const segments = videoFiles(await handle.artifacts.stopVideo!(operation()));
      expect(segments).toHaveLength(1);
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('input')!).opacity)).toBe('1');
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('i')!).position)).toBe('static');
      const webm = Buffer.from(await segments[0]!.data.arrayBuffer());
      expect((await videoFrame(page, webm, 'withStripe')).inked).toBeCloseTo(0.25, 2);
      expect((await videoFrame(page, webm)).inked).toBe(0);
    });
  });

  it('keeps the original click targets of visible controls that overlap fields', async () => {
    const engine = web({ screencast: { maskFields: true } });
    await withHandle(engine, app, async (handle) => {
      await openHome(engine, handle, app);
      const page = await testPage(handle);
      await page.setContent(`
        <style>
          body { height: 3000px }
          section { display: none; position: absolute; inset: 0 }
          div:focus-within > section { display: block }
        </style>
        <div dir="rtl"><input><i role="button" style="margin-right:-30px">x</i></div>
        <div style="position:relative; width:165px">
          <span style="position:absolute; right:5px; top:4px"><button>Show</button></span>
          <input type="password" style="box-sizing:border-box; width:165px; height:30px">
          <section>Menu</section>
        </div>
      `);
      const targets = (action?: 'focus' | 'blur') => page.evaluate(method => {
        if (method) document.querySelector('button')![method]();
        return [...document.querySelectorAll('i,button')].map(el => {
          const { x, y, width, height } = el.getBoundingClientRect();
          return document.elementFromPoint(x + width / 2, y + height / 2)?.localName;
        });
      }, action);
      expect(await targets()).toEqual(['input', 'button']);
      await handle.artifacts.startVideo!(operation());
      expect(await targets()).toEqual(['input', 'button']);
      await page.evaluate(() => {
        const menu = document.createElement('aside');
        menu.style.cssText = 'position:absolute; inset:0';
        document.querySelector('span')!.parentElement!.append(menu);
      });
      expect(await targets()).toEqual(['input', 'aside']);
      await page.evaluate(() => document.querySelector('aside')!.remove());
      expect(await targets()).toEqual(['input', 'button']);
      await page.evaluate(() => {
        scrollTo(0, 2_000);
        document.body.dataset.changed = 'true';
      });
      expect(await page.evaluate(() => scrollY)).toBeGreaterThan(0);
      await page.evaluate(() => scrollTo(0, 0));
      await expect.poll(() => targets()).toEqual(['input', 'button']);
      expect(await targets('focus')).toEqual(['input', 'section']);
      expect(await targets('blur')).toEqual(['input', 'button']);
      await expect(handle.artifacts.stopVideo!(operation())).resolves.toHaveLength(1);
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('span')!).zIndex)).toBe('auto');
    });
  });

  it('keeps the original click target inside a transformed wrapper while fields are masked', async () => {
    const engine = web({ screencast: { maskFields: true } });
    await withHandle(engine, app, async (handle) => {
      await openHome(engine, handle, app);
      const page = await testPage(handle);
      await page.setContent(`
        <div style="position:relative; width:200px">
          <span style="position:absolute; inset:0; pointer-events:none; transform:translateZ(0)">
            <button style="position:absolute; right:4px; top:4px; pointer-events:auto">Show</button>
          </span>
          <input type="password" style="width:200px; height:30px">
        </div>
      `);
      const point = await page.evaluate(() => {
        const rect = document.querySelector('button')!.getBoundingClientRect();
        const x = rect.x + rect.width / 2;
        const y = rect.y + rect.height / 2;
        document.querySelector('button')!.addEventListener('click', () => { document.querySelector('input')!.type = 'text'; });
        return { x, y, target: document.elementFromPoint(x, y)?.localName };
      });
      expect(point.target).toBe('button');
      await handle.artifacts.startVideo!(operation());
      await handle.performAt({ x: point.x, y: point.y }, { kind: 'tap' }, operation());
      expect(await page.evaluate(() => document.querySelector('input')!.type)).toBe('text');
      await expect(handle.artifacts.stopVideo!(operation())).resolves.toHaveLength(1);
      expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
    });
  });

  it('hides listbox options and still verifies dropdown pickers when the select changes size', async () => {
    const engine = web({ viewport: { width: 384, height: 256 }, screencast: { maskFields: true } });
    await withHandle(engine, app, async (handle) => {
      await openHome(engine, handle, app);
      const page = await testPage(handle);
      await page.setContent(`
        <style>
          body { background: linear-gradient(white 75%, black 75%) fixed }
          option { background: lime }
          #choices::picker(select) { opacity: 1 !important }
        </style>
        <select multiple id="choices"><option>First</option><option>Second</option></select>
        <select size="2"><option>Third</option><option>Fourth</option></select>
      `);
      await handle.artifacts.startVideo!(operation());
      const [video] = videoFiles(await handle.artifacts.stopVideo!(operation()));
      expect((await videoFrame(page, Buffer.from(await video!.data.arrayBuffer()))).inked).toBeCloseTo(0.25, 2);
      await handle.artifacts.startVideo!(operation());
      await page.evaluate(() => { document.querySelector('select')!.size = 1; });
      await expect(handle.artifacts.stopVideo!(operation())).rejects.toThrow('A select picker is visible');
      expect(await page.evaluate(() => document.adoptedStyleSheets.length)).toBe(0);
    });
  });

  it('hides the open select picker painted above the page', async () => {
    const engine = web({ viewport: { width: 384, height: 256 }, screencast: { maskFields: true } });
    await withHandle(engine, app, async (handle) => {
      await openHome(engine, handle, app);
      const page = await testPage(handle);
      await page.setContent(`
        <style>
          body { background: linear-gradient(white 75%, black 75%) fixed }
          select, ::picker(select) { appearance: base-select }
          option { background: lime }
        </style>
        <select><option>Sample</option><option>Another</option></select>
      `);
      await handle.artifacts.startVideo!(operation());
      await handle.performAt({ x: 18, y: 18 }, { kind: 'tap' }, operation());
      expect(await page.evaluate(() => document.querySelector('select')!.matches(':open'))).toBe(true);
      const [video] = videoFiles(await handle.artifacts.stopVideo!(operation()));
      expect((await videoFrame(page, Buffer.from(await video!.data.arrayBuffer()))).inked).toBeCloseTo(0.25, 2);
    });
  });

  it('refuses a view transition that still shows the page from before masking', async () => {
    const engine = web({ screencast: { maskFields: true } });
    await withHandle(engine, app, async (handle) => {
      await openHome(engine, handle, app);
      const page = await testPage(handle);
      await page.setContent('<style>::view-transition-old(root) { animation-play-state: paused }</style><input value="sample">');
      await page.evaluate(async () => {
        await document.startViewTransition(() => document.querySelector('input')!.remove()).ready;
      });
      await expect(handle.artifacts.startVideo!(operation())).rejects.toMatchObject({ code: 'POLICY_DENIED' });
      expect(await page.evaluate(() => document.adoptedStyleSheets.length)).toBe(0);
    });
  });

  it.each([
    ['navigation', 'document changed'],
    ['hidden frame', 'embedded frame'],
  ])('withholds masked video on %s during capture', async (change, reason) => {
    const engine = web({ screencast: { maskFields: true } });
    await withHandle(engine, app, async (handle) => {
      await openHome(engine, handle, app);
      const page = await testPage(handle);
      await handle.artifacts.startVideo!(operation());
      if (change === 'navigation') {
        await handle.navigate({ url: `${app.url}/form` }, operation());
      } else {
        await page.evaluate(() => {
          const frame = document.createElement('iframe');
          frame.hidden = true;
          document.body.append(frame);
          frame.remove();
        });
      }
      await expect.poll(() => page.evaluate(() => getComputedStyle(document.querySelector('input')!).opacity)).toBe('1');
      await expect(handle.artifacts.stopVideo!(operation())).rejects.toMatchObject({
        code: 'POLICY_DENIED', message: expect.stringContaining(reason),
      });
      expect(existsSync(path.join(handle.dir, 'video.webm'))).toBe(false);
    });
  });

  it.each(['open', 'closed', 'none'] as const)('checks masked video when the final screenshot has a shadow tree of type %s', async (mode) => {
    const engine = web({ screencast: { maskFields: true } });
    await withHandle(engine, app, async (handle) => {
      await openHome(engine, handle, app);
      const page = await testPage(handle);
      await handle.artifacts.startVideo!(operation());
      const { connection } = chromiumOf(handle).target(undefined).page;
      const send = connection.send.bind(connection);
      using spy = vi.spyOn(connection, 'send');
      let pending = 0;
      let peak = 0;
      spy.mockImplementation(async (method, params, session) => {
        if (method === 'DOM.describeNode') {
          peak = Math.max(peak, ++pending);
          try {
            return await send(method, params, session);
          } finally {
            pending -= 1;
          }
        }
        if (method !== 'Page.captureScreenshot') return send(method, params, session);
        await page.evaluate((kind) => {
          const wrapper = document.createElement('div');
          wrapper.id = 'temporary';
          if (kind !== 'open') wrapper.innerHTML = '<span></span>'.repeat(200);
          const host = wrapper.appendChild(document.createElement('div'));
          const root = kind === 'none' ? host : host.attachShadow({ mode: kind });
          const input = root.appendChild(document.createElement('input'));
          input.style.cssText = 'background:lime;width:240px;height:100px';
          document.body.append(wrapper);
        }, mode);
        const shot = await send(method, params, session);
        if (mode !== 'open') await page.evaluate(() => document.getElementById('temporary')!.remove());
        return shot;
      });
      const result = await handle.artifacts.stopVideo!(operation()).then(files => ({ count: files.length }), (error: unknown) => error);
      const denied = { code: 'POLICY_DENIED', message: expect.stringContaining('shadow tree') };
      expect(result).toMatchObject(mode === 'none' ? { count: 1 } : denied);
      expect(peak > 1).toBe(mode !== 'open');
      expect(peak).toBeLessThan(200);
      expect(existsSync(path.join(handle.dir, 'video.webm'))).toBe(mode === 'none');
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('input')!).opacity)).toBe('1');
    });
  });

  it('keeps the first masked capture timeout and removes the mask', async () => {
    const engine = web({ screencast: { maskFields: true } });
    await withHandle(engine, app, async (handle) => {
      await openHome(engine, handle, app);
      const page = await testPage(handle);
      await handle.artifacts.startVideo!(operation());
      const { connection } = chromiumOf(handle).target(undefined).page;
      const send = connection.send.bind(connection);
      using spy = vi.spyOn(connection, 'send');
      spy.mockImplementation(async (method, params, session) => {
        if (method === 'DOMSnapshot.captureSnapshot') return new Promise<never>(() => {});
        return send(method, params, session);
      });
      await expect(handle.artifacts.stopVideo!(operation())).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT', videoDiscarded: true });
      expect(existsSync(path.join(handle.dir, 'video.webm'))).toBe(false);
      expect(await page.evaluate(() => document.adoptedStyleSheets.length)).toBe(0);
    });
  });

  it.each(['startup', 'removal'])('preserves the transport error during field mask %s and restores controls', async (stage) => {
    const engine = web({ screencast: { maskFields: true } });
    await withHandle(engine, app, async (handle) => {
      await openHome(engine, handle, app);
      const page = await testPage(handle);
      if (stage === 'removal') await handle.artifacts.startVideo!(operation());
      const { connection } = chromiumOf(handle).target(undefined).page;
      const send = connection.send.bind(connection);
      const cause = new Error('recording unavailable');
      let failed = false;
      using spy = vi.spyOn(connection, 'send');
      spy.mockImplementation(async (method, params, session) => {
        const remove = method === 'Runtime.callFunctionOn' && (params as { arguments?: { value?: unknown }[] }).arguments?.[0]?.value === true;
        if (!failed && (stage === 'startup' ? method === 'Page.captureScreenshot' : remove)) {
          failed = true;
          throw cause;
        }
        return send(method, params, session);
      });
      const action = stage === 'startup' ? handle.artifacts.startVideo!(operation()) : handle.artifacts.stopVideo!(operation());
      await expect(action).rejects.toMatchObject({ code: 'ENGINE_FAILURE', cause, message: expect.stringContaining(cause.message) });
      expect(existsSync(path.join(handle.dir, 'video.webm'))).toBe(false);
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('input')!).opacity)).toBe('1');
    });
  });

  it('keeps a failed mask removal retryable until the live page is restored', async () => {
    const engine = web({ screencast: { maskFields: true } });
    await withHandle(engine, app, async (handle) => {
      await openHome(engine, handle, app);
      const page = await testPage(handle);
      await handle.artifacts.startVideo!(operation());
      const { connection } = chromiumOf(handle).target(undefined).page;
      const send = connection.send.bind(connection);
      using spy = vi.spyOn(connection, 'send');
      spy.mockImplementation(async (method, params, session) => {
        if (method === 'Runtime.callFunctionOn' && (params as { arguments?: { value?: unknown }[] }).arguments?.[0]?.value === true) {
          throw new Error('mask removal unavailable');
        }
        return send(method, params, session);
      });
      const failed = handle.artifacts.stopVideo!(operation());
      await expect(failed).rejects.toThrow('mask removal unavailable');
      await expect(failed).rejects.toHaveProperty('videoDiscarded', false);
      expect(await page.evaluate(() => document.adoptedStyleSheets.length)).toBe(1);
      spy.mockRestore();
      await expect(handle.artifacts.stopVideo!(operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE', videoDiscarded: true });
      expect(await page.evaluate(() => document.adoptedStyleSheets.length)).toBe(0);
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('input')!).opacity)).toBe('1');
      await handle.artifacts.startVideo!(operation());
      await expect(handle.artifacts.stopVideo!(operation())).resolves.toHaveLength(1);
    });
  });

  it.each([false, true])('recovers when an earlier video segment disappears with maskFields=%s', async (maskFields) => {
    const engine = web({ screencast: { maskFields } });
    await withHandle(engine, app, async (handle) => {
      await openHome(engine, handle, app);
      await handle.artifacts.startVideo!(operation());
      await handle.openApp({ restart: true }, operation());
      const file = path.join(handle.dir, 'video.webm');
      renameSync(file, file + '.moved');
      const failed = handle.artifacts.stopVideo!(operation());
      const expected = maskFields ? { code: 'ENGINE_FAILURE', videoDiscarded: true } : { code: 'ENGINE_FAILURE' };
      await expect(failed).rejects.toMatchObject(expected);
      expect(existsSync(path.join(handle.dir, 'video-part2.webm'))).toBe(!maskFields);
      await expect(handle.artifacts.stopVideo!(operation())).resolves.toEqual([]);
      await handle.artifacts.startVideo!(operation());
      await expect(handle.artifacts.stopVideo!(operation())).resolves.toHaveLength(1);
    });
  });

  it('retries a failed segment deletion before confirming a masked recording was discarded', async () => {
    const engine = web({ screencast: { maskFields: true } });
    await withHandle(engine, app, async (handle) => {
      await openHome(engine, handle, app);
      await handle.artifacts.startVideo!(operation());
      await handle.openApp({ restart: true }, operation());
      const file = path.join(handle.dir, 'video.webm');
      const saved = file + '.saved';
      renameSync(file, saved);
      mkdirSync(file);
      try {
        await handle.navigate({ url: `${app.url}/form` }, operation());
        const failed = handle.artifacts.stopVideo!(operation());
        await expect(failed).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
        await expect(failed).rejects.toHaveProperty('videoDiscarded', false);
      } finally {
        rmdirSync(file);
        renameSync(saved, file);
      }
      await expect(handle.artifacts.stopVideo!(operation())).rejects.toMatchObject({ code: 'POLICY_DENIED', videoDiscarded: true });
      expect(existsSync(file)).toBe(false);
      expect(existsSync(path.join(handle.dir, 'video-part2.webm'))).toBe(false);
    });
  });

  it('withholds the entire recording when a field overrides the mask, even transiently', async () => {
    const engine = web({ screencast: { maskFields: true } });
    await withHandle(engine, app, async (handle) => {
      await openHome(engine, handle, app);
      const page = await testPage(handle);
      await page.setContent('<input>');
      await handle.artifacts.startVideo!(operation());
      await page.evaluate(async () => {
        const field = document.querySelector('input')!;
        field.style.setProperty('opacity', '1', 'important');
        await new Promise(requestAnimationFrame);
        field.removeAttribute('style');
      });
      await expect(handle.artifacts.stopVideo!(operation())).rejects.toMatchObject({ code: 'POLICY_DENIED' });
      expect(existsSync(path.join(handle.dir, 'video.webm'))).toBe(false);
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('input')!).opacity)).toBe('1');
    });
  });

  it.each(['startup', 'stop'])('withholds masked video when the active tab closes during %s', async (stage) => {
    const engine = web({ screencast: { maskFields: true } });
    await withHandle(engine, app, async (handle) => {
      await openHome(engine, handle, app);
      if (stage === 'stop') await handle.artifacts.startVideo!(operation());
      const page = chromiumOf(handle).target(undefined).page;
      const { connection, session } = page;
      const send = connection.send.bind(connection);
      const command = stage === 'startup' ? 'Page.getLayoutMetrics' : 'Page.captureScreenshot';
      using spy = vi.spyOn(connection, 'send');
      spy.mockImplementation((method, params, id) => {
        if (method !== command || id !== session.sessionId) return send(method, params, id);
        return Promise.all([session.once('Page.frameNavigated'), page.close()]);
      });
      const action = stage === 'startup' ? handle.artifacts.startVideo!(operation()) : handle.artifacts.stopVideo!(operation());
      await expect(action).rejects.toMatchObject({ code: 'POLICY_DENIED', ...(stage === 'stop' && { videoDiscarded: true }) });
      expect(connection.isClosed()).toBe(false);
      expect(existsSync(path.join(handle.dir, 'video.webm'))).toBe(false);
    });
  });

  it.each(['detach', 'navigation race'] as const)('discards all segments when the active tab closes during capture (%s)', async (event) => {
    const engine = web({ screencast: { maskFields: true } });
    await withHandle(engine, app, async (handle) => {
      await handle.navigate({ url: `${app.url}/form` }, operation());
      const first = await testPage(handle);
      const tab = await handle.screens.open!(operation());
      await handle.artifacts.startVideo!(operation());
      await handle.screens.focus({ id: tab.id }, operation());
      const { connection, session } = chromiumOf(handle).target(undefined).page;
      const send = connection.send.bind(connection);
      using spy = vi.spyOn(connection, 'send');
      await new Promise<void>((resolve) => {
        spy.mockImplementation((method, params, id) => {
          if (method !== 'Page.captureScreenshot') return send(method, params, id);
          resolve();
          if (event === 'navigation race') return Promise.reject(new Error('Inspected target navigated or closed'));
          return session.once('Page.frameNavigated');
        });
      });
      await handle.screens.close({ id: tab.id }, operation());
      expect(await first.evaluate(() => getComputedStyle(document.querySelector('input')!).opacity)).toBe('1');
      await expect(handle.artifacts.stopVideo!(operation())).rejects.toMatchObject({ code: 'POLICY_DENIED', videoDiscarded: true });
      expect(existsSync(path.join(handle.dir, 'video.webm'))).toBe(false);
    });
  });

  it('refuses nested frames and closed shadow trees without leaving controls hidden', async () => {
    const engine = web({ screencast: { maskFields: true } });
    await withHandle(engine, app, async (handle) => {
      await openHome(engine, handle, app);
      const page = await testPage(handle);
      await page.setContent('<input><iframe></iframe>');
      await expect(handle.artifacts.startVideo!(operation())).rejects.toThrow(/field masking/);
      await page.evaluate(() => document.querySelector('iframe')!.remove());
      await handle.artifacts.startVideo!(operation());
      await expect(handle.artifacts.stopVideo!(operation())).resolves.toHaveLength(1);
      await page.evaluate(() => {
        document.body.replaceChildren();
        document.body.attachShadow({ mode: 'closed' }).append(document.createElement('input'));
      });
      await expect(handle.artifacts.startVideo!(operation())).rejects.toThrow(/field masking/);
      expect(await page.evaluate(() => document.adoptedStyleSheets.length)).toBe(0);
    });
  });

  it('records a video per page at the viewport size: a restart and a state reset each continue in a new segment', async () => {
    const engine = web();
    const nodesOf = (snapshot: { root: SemanticNode }) => [...walk(snapshot.root)];
    await withHandle(engine, app, async (handle) => {
      await handle.navigate({ url: `${app.url}/form` }, operation());
      await handle.artifacts.startVideo!(operation());
      const page = await testPage(handle);
      const original = chromiumOf(handle).target(undefined).page;
      const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      const observed = nodesOf(await handle.observe({ pixels: true }, operation()));
      const textbox = observed.find((node) => node.role === 'textbox' && node.name === 'First');
      await handle.perform(textbox!.ref, { kind: 'fill', value: 'recorded', sensitive: false }, operation());
      await handle.artifacts.screenshot({}, operation());
      await handle.openApp({ restart: true }, operation());
      expect(chromiumOf(handle).target(undefined).page).not.toBe(original);
      expect((await testPage(handle)).url()).toBe(`${app.url}/`);
      await handle.navigate({ url: `${app.url}/form` }, operation());
      await waitForPaint(handle);
      await handle.reset(operation());
      expect((await handle.screens.list(operation())).screens).toHaveLength(0);
      await handle.navigate({ url: `${app.url}/` }, operation());
      await waitForPaint(handle);
      const segments = videoFiles(await handle.artifacts.stopVideo!(operation()));
      expect(['video.webm', 'video-part2.webm', 'video-part3.webm'].map((name) => existsSync(path.join(handle.dir, name)))).toEqual([true, true, true]);
      expect(segments).toHaveLength(3);
      const viewer = await testPage(handle);
      for (const [index, segment] of segments.entries()) {
        const label = `segment ${String(index + 1)}`;
        expect(segment.data.type).toBe('video/webm');
        expect(segment.data.size).toBeGreaterThan(0);
        const webm = Buffer.from(await segment.data.arrayBuffer());
        expect(webm.subarray(0, 4).toString('hex')).toBe('1a45dfa3');
        expect(Number.isNaN(Date.parse(segment.startedAt))).toBe(false);
        const frame = await videoFrame(viewer, webm);
        expect({ width: frame.width, height: frame.height }, label).toEqual(viewport);
        expect(frame.padded, `${label} padded`).toBeLessThan(0.01);
        expect(frame.inked, `${label} inked`).toBeGreaterThan(0.0005);
      }
    });
  });

  it('records a video started mid-test at the viewport size, each time it starts', async () => {
    const engine = web();
    await withHandle(engine, app, async (handle) => {
      await handle.navigate({ url: `${app.url}/` }, operation());
      const viewer = await testPage(handle);
      const viewport = await viewer.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      const segments: VideoFile[] = [];
      for (const url of [`${app.url}/form`, `${app.url}/`]) {
        await handle.artifacts.startVideo!(operation());
        await handle.navigate({ url }, operation());
        await waitForPaint(handle);
        segments.push(...videoFiles(await handle.artifacts.stopVideo!(operation())));
      }
      expect(['video.webm', 'video-part2.webm'].map((name) => existsSync(path.join(handle.dir, name)))).toEqual([true, true]);
      expect(segments).toHaveLength(2);
      for (const [index, segment] of segments.entries()) {
        const label = `segment ${String(index + 1)}`;
        const frame = await videoFrame(viewer, Buffer.from(await segment.data.arrayBuffer()));
        expect({ width: frame.width, height: frame.height }, label).toEqual(viewport);
        expect(frame.padded, `${label} padded`).toBeLessThan(0.01);
        expect(frame.inked, `${label} inked`).toBeGreaterThan(0.0005);
      }
    });
  });

  it('rejects a video that cannot start and leaves the session working', async () => {
    const engine = web();
    await withHandle(engine, app, async (handle) => {
      await handle.navigate({ url: `${app.url}/` }, operation());
      const { connection } = chromiumOf(handle).target(undefined).page;
      const send = connection.send.bind(connection);
      const spy = vi.spyOn(connection, 'send').mockImplementation(async (method, params, session) => {
        if (method === 'Page.startScreencast') throw new Error('screencast unavailable');
        return send(method, params, session);
      });
      try {
        await expect(handle.artifacts.startVideo!(operation())).rejects.toThrow('screencast unavailable');
      } finally {
        spy.mockRestore();
      }
      await handle.navigate({ url: `${app.url}/form` }, operation());
      expect((await testPage(handle)).url()).toBe(`${app.url}/form`);
    });
  });

  it('waits for a navigation to attach video to the first page', async () => {
    const engine = web();
    await withHandle(engine, app, async (handle) => {
      await handle.artifacts.startVideo!(operation());
      expect((await handle.screens.list(operation())).screens).toHaveLength(0);
      await handle.navigate({ url: `${app.url}/` }, operation());
      await waitForPaint(handle);
      const segments = videoFiles(await handle.artifacts.stopVideo!(operation()));
      const file = path.join(handle.dir, 'video.webm');
      expect(segments).toHaveLength(1);
      expect(segments[0]!.data.size).toBe(statSync(file).size);
      expect(statSync(file).size).toBeGreaterThan(0);
    });
  });

  it('waits for the web fonts the page is loading before a screenshot and an observation\'s pixels', async () => {
    await withHandle(web(), app, async (handle) => {
      await handle.navigate({ url: `${app.url}/` }, operation());
      const page = await testPage(handle);
      const loadFont = (url: string) => page.evaluate((source: string) => {
        const face = new FontFace('Late', `url(${source})`);
        document.fonts.add(face);
        face.load().catch(() => undefined);
        return document.fonts.status;
      }, url);
      const fontsStatus = () => page.evaluate(() => document.fonts.status);

      expect(await loadFont('/late-font?shot')).toBe('loading');
      await handle.artifacts.screenshot({}, operation());
      expect(await fontsStatus()).toBe('loaded');

      expect(await loadFont('/late-font?observe')).toBe('loading');
      expect((await handle.observe({ pixels: true }, operation())).pixels).toBeDefined();
      expect(await fontsStatus()).toBe('loaded');
    });
  });

  it('masks secure fields in artifact screenshots', async () => {
    const engine = web();
    await withHandle(engine, app, async (handle) => {
      await handle.navigate({ url: `${app.url}/login` }, operation());
      const nodes = await handle.locate(byRole('textbox'), operation());
      const user = nodes.find((node) => node.name === 'User');
      expect(user?.rect).toBeDefined();
      const [password] = await handle.locate(selectorNode('input[type=password]'), operation());
      expect(password?.rect).toBeDefined();
      await handle.perform(password!.ref, { kind: 'fill', value: 'hunter2', sensitive: true }, operation());

      const image = decodePng(await blobBytes(handle.artifacts.screenshot({}, operation())));
      const centre = (rect: NonNullable<SemanticNode['rect']>) =>
        [Math.round(rect.x + rect.width / 2), Math.round(rect.y + rect.height / 2)] as const;
      const [px, py] = centre(password!.rect!);
      const [ux, uy] = centre(user!.rect!);
      expect(image.pixelAt(px, py).slice(0, 3)).toEqual([0, 0, 0]);
      expect(image.pixelAt(ux, uy).slice(0, 3)).toEqual([255, 255, 255]);
    });
  });
});
