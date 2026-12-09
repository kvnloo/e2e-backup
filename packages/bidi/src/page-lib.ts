/**
 * The engine's page-side library: the semantic reader, the node operations,
 * the screenshot masks, and the selector queries, each a self-contained
 * function in `in-page/`, sent as source text. A call names one entry and
 * passes its arguments as one JSON string; the entry answers JSON, except
 * `read`, whose answer also carries each iframe's window, which the
 * protocol answers as that frame's browsing context.
 *
 * It runs in the page's own realm, as the web engine's reader does: the
 * closed shadow roots the preload script records are only reachable there.
 * The source goes to each document once: the library is built there, and
 * the protocol hands the engine a handle to it that no page script can
 * reach (`callFunctionInRealm`).
 */

import { BidiError, type BidiConnection, type BidiEventParams } from './protocol/connection.ts';
import { activeUnder, nextFrame, nodeOp, type NodeOps } from './in-page/node-ops.ts';
import { actionPoint, framePoint, scrollNodeIntoView, type PointAnswer, type ScrollMode } from './in-page/actionability.ts';
import { scrollJump, type Edge, type JumpAnswer } from './in-page/scroll-to.ts';
import { querySelectorAllFunction } from './in-page/selectors.ts';
import { labelPrecedenceFunction } from './in-page/label-precedence.ts';
import { roleStatesFunction } from './in-page/role-states.ts';
import { MODAL_ORDER_INIT_SCRIPT, placeMasks, readSemanticsFunction, REGISTRY_KEY, removeMasks, type MaskState, type RawObservedNode, type SemanticMode } from '@e2e-dev/dom';

/** Where the preload script records closed shadow roots; the reader and the masks repeat the literal. */
const CLOSED_SHADOW_ROOTS_KEY = 'e2e.closedShadowRoots';

/**
 * The preload script every page of an attempt runs before its own scripts:
 * it keeps each closed shadow root reachable for the reader and the masks,
 * in a WeakMap keyed by host that the page cannot enumerate.
 */
const CLOSED_SHADOW_PRELOAD = `() => {
  const key = Symbol.for(${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)});
  if (Object.prototype.hasOwnProperty.call(globalThis, key)) return;
  const roots = new WeakMap();
  Object.defineProperty(globalThis, key, { value: roots, enumerable: false, configurable: false, writable: false });
  const attachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) {
    const root = attachShadow.call(this, init);
    if (root.mode === 'closed') roots.set(this, root);
    return root;
  };
}`;

/**
 * What a read, a measure, or a mask placement throws in a document with no
 * root element: a frame between two documents (Firefox runs a call there
 * while a navigation replaces it). `errors.ts` reads it as a document that
 * is gone, so a locate reads again, an observation leaves the frame out, and
 * a screenshot is taken again.
 */
export const NO_ROOT_ELEMENT = 'the document has no root element: it is between two documents';

/** Where the preload script keeps the page's built-ins as they were before its own scripts ran: a string key, so finding the copy needs none of the built-ins a page can replace (`Symbol` among them). */
const PRISTINE_KEY = 'e2e.pristine';

/**
 * A page expression for the preload script's copy of the built-ins
 * (`PRISTINE_GLOBALS`), or the page's own where no preload ran: page code
 * sent outside the library destructures what it uses from it, so a page
 * that replaces a built-in does not break that code either.
 */
export const PRISTINE = `(globalThis[${JSON.stringify(PRISTINE_KEY)}] ?? globalThis)`;

/**
 * The globals the library names, which a page can replace (`window.Map = 1`,
 * `window.Event = null`): the library reads each from the preload script's
 * copy, so a page that replaces one does not break a locate or an action.
 */
const PRISTINE_GLOBALS = [
  'Array', 'Object', 'JSON', 'Math', 'Number', 'String', 'Symbol', 'Reflect', 'RegExp', 'Error', 'Promise',
  'Map', 'Set', 'WeakMap', 'WeakSet', 'WeakRef', 'URL', 'Event', 'DragEvent', 'DataTransfer', 'File', 'Uint8Array', 'atob', 'CSSStyleSheet',
  'Node', 'Document', 'DocumentFragment', 'ShadowRoot', 'Element', 'HTMLElement', 'HTMLAnchorElement', 'HTMLButtonElement',
  'HTMLImageElement', 'HTMLInputElement', 'HTMLOptionElement', 'HTMLSelectElement', 'HTMLSlotElement', 'HTMLTextAreaElement',
  'SVGElement', 'SVGAElement', 'SVGTitleElement', 'MathMLElement',
] as const;

/**
 * The preload script that copies `PRISTINE_GLOBALS` before the page's own
 * scripts run, onto a property the page cannot enumerate.
 */
const PRISTINE_PRELOAD = `() => {
  const key = ${JSON.stringify(PRISTINE_KEY)};
  if (Object.prototype.hasOwnProperty.call(globalThis, key)) return;
  const pristine = Object.create(null);
  for (const name of ${JSON.stringify(PRISTINE_GLOBALS)}) pristine[name] = globalThis[name];
  Object.defineProperty(globalThis, key, { value: Object.freeze(pristine), enumerable: false, configurable: false, writable: false });
}`;

/**
 * The web engine's record of the order modal dialogs were shown in, which the
 * reader reads to tell the top one when focus is in none of them. BiDi takes
 * a function declaration, so the shared script (an expression statement) runs
 * inside one.
 */
const MODAL_ORDER_PRELOAD = `() => { ${MODAL_ORDER_INIT_SCRIPT} }`;

/**
 * Registers the scripts every page of `userContext` runs before its own. The
 * engine opens each attempt's user context through this, and so does anything
 * that reads a page as the engine does, so a script added here reaches both.
 */
export async function installPreloadScripts(connection: BidiConnection, userContext: string): Promise<void> {
  await connection.send('script.addPreloadScript', { functionDeclaration: PRISTINE_PRELOAD, userContexts: [userContext] });
  await connection.send('script.addPreloadScript', { functionDeclaration: CLOSED_SHADOW_PRELOAD, userContexts: [userContext] });
  await connection.send('script.addPreloadScript', { functionDeclaration: MODAL_ORDER_PRELOAD, userContexts: [userContext] });
}

/**
 * Firefox's own context menu, which a right click opens when the page lets
 * its `contextmenu` event through. Firefox sends the engine's mouse input
 * the way a real mouse's goes (`remote.events.async.mouse.enabled` in
 * `launch/flags.ts`), so that menu stays open after the step and takes a
 * later click, of this test or the next one in the browser: a tap that
 * lands on its Reload item reloads the page. The preload cancels the event
 * after the page's own listeners have seen it: a listener the window adds
 * as the event starts runs after every listener it had before, and the
 * page's handlers read `defaultPrevented` as the app left it.
 */
const NO_NATIVE_CONTEXT_MENU_PRELOAD = `() => {
  addEventListener('contextmenu', (event) => {
    if (!event.isTrusted) return;
    addEventListener('contextmenu', (late) => { if (late === event && !late.defaultPrevented) late.preventDefault(); }, { once: true });
  }, true);
}`;

/** Keeps Firefox from opening its own context menu over the pages of `userContext` (`NO_NATIVE_CONTEXT_MENU_PRELOAD`). */
export async function suppressNativeContextMenu(connection: BidiConnection, userContext: string): Promise<void> {
  await connection.send('script.addPreloadScript', { functionDeclaration: NO_NATIVE_CONTEXT_MENU_PRELOAD, userContexts: [userContext] });
}

/**
 * Keeps a page from registering a service worker, as Playwright's
 * `serviceWorkers: 'block'` does for `@e2e-dev/web`: `register` resolves
 * with nothing and warns. A worker answers its page's requests from its own
 * cache, without the configured headers.
 */
const NO_SERVICE_WORKER_PRELOAD = `() => {
  if (globalThis.ServiceWorkerContainer) ServiceWorkerContainer.prototype.register = async () => { console.warn('Service Worker registration blocked by e2e: the target sets headers'); };
}`;

/** Blocks service worker registration in the pages of `userContext` (`NO_SERVICE_WORKER_PRELOAD`). */
export async function blockServiceWorkers(connection: BidiConnection, userContext: string): Promise<void> {
  await connection.send('script.addPreloadScript', { functionDeclaration: NO_SERVICE_WORKER_PRELOAD, userContexts: [userContext] });
}

/** The library's entries, by name, with the arguments each takes and what it answers. */
export interface PageLibrary {
  /**
   * Reads the document; with `selectors`, also the ids of the elements each
   * one matches, with `roles`, what a role query reads beyond the tree
   * (`ReadAnswer.roles`), and with `labels`, the labels a label query for a
   * pattern searches (`ReadAnswer.labels`).
   */
  read(options: ReadOptions, selectors: readonly string[], roles: boolean, labels: boolean): ReadAnswer;
  /**
   * For each query, the elements its selector matches searched from each
   * element a read stamped with an id in its scopes, as Playwright searches
   * `scope >> selector`: their ids, and how many matches no read stamped.
   * One call answers every query a locate asks of the document at once, so
   * a `filter({ has })` over many matches sends the library once.
   */
  queryWithin(queries: readonly ScopedQuery[]): readonly ScopedMatches[];
  /** Runs one node operation on the element a read stamped with `id`. */
  op<K extends keyof NodeOps>(id: string, name: K, args: Parameters<NodeOps[K]>): ReturnType<NodeOps[K]>;
  /** The point a pointer action on the element goes to, once it holds still, scrolled as `scroll` says (`in-page/actionability.ts`). */
  actionPoint(id: string, enabled: boolean, scroll: ScrollMode): PointAnswer;
  /** One jump of `scrollTo` toward an edge, from the element with `id` or, for null, the page (`in-page/scroll-to.ts`). */
  scrollJump(id: string | null, edge: Edge, key: string): JumpAnswer;
  /** Scrolls the element into view once it holds still (`in-page/actionability.ts`). */
  scrollNodeIntoView(id: string): 'scrolled' | 'moving' | 'no-box';
  /** Runs one node operation on the focused element, through open and recorded shadow roots; null when nothing holds focus. */
  focused<K extends keyof NodeOps>(name: K, args: Parameters<NodeOps[K]>): ReturnType<NodeOps[K]> | null;
  /** The window of the iframe that holds this document's focus, which answers as that frame's browsing context; null when focus is in this document. */
  focusedFrame(): Window | null;
  /**
   * Where the frame's content starts in this document's viewport, and, for a
   * point of the frame's own viewport, the offset that takes that point here
   * through the transforms of the frame and the elements above it, and
   * whether the frame is what a click at that point reaches: shown, and not
   * covered.
   */
  frameBox(selector: string, x?: number, y?: number): { readonly x: number; readonly y: number; readonly hit: boolean } | null;
  placeMasks(selector: string): MaskState;
  removeMasks(selector: string): MaskState;
  /** The viewport, the page's size, and where it is scrolled to, in CSS pixels. */
  metrics(): PageMetrics;
  /** Resolves after the next frame renders. */
  nextFrame(): void;
  /** The document's readiness. */
  readyState(): string;
  /**
   * An HTML drag from one viewport point to another, as the drag events a
   * person's drag fires (`dragstart` through `dragend`, with one
   * `DataTransfer`): `none` when nothing draggable is at `from` and
   * `cancelled` when the app cancelled `dragstart`, so the drag is the
   * pointer's; `refused` when the element under `to` took no drop.
   */
  htmlDrag(fromX: number, fromY: number, toX: number, toY: number): 'none' | 'cancelled' | 'dropped' | 'refused';
}

export interface PageMetrics {
  readonly width: number;
  readonly height: number;
  readonly scrollX: number;
  readonly scrollY: number;
  readonly pageWidth: number;
  readonly pageHeight: number;
  readonly devicePixelRatio: number;
}

/** One scoped selector query: the selector, and the ids of the elements it is searched from. */
export type ScopedQuery = readonly [selector: string, scopes: readonly string[]];

/** What a scoped selector matched: the ids a read stamped, the matches it never stamped, or why the page could not read the selector. */
export interface ScopedMatches {
  readonly ids: string[];
  readonly unlisted: number;
  readonly invalid?: string;
}

export interface ReadOptions {
  readonly testIdAttribute: string;
  readonly secureFieldSelector: string;
  readonly mode: Extract<SemanticMode, { kind: 'tree' | 'all' }>;
}

/** One document's read, as the page answers it. */
export interface ReadAnswer {
  readonly nodes: RawObservedNode[];
  readonly ids: string[];
  readonly truncated: boolean;
  readonly href: string;
  readonly title: string;
  readonly baseURI: string;
  readonly viewport: { readonly width: number; readonly height: number };
  /** The ids of the elements each selector matched, by selector, in the order the selector found them: Playwright's, not always document order. */
  readonly selected: Record<string, string[]>;
  /** How many elements each selector matched in the whole document, read or not: a read cut at its node cap lists only some. */
  readonly counts: Record<string, number>;
  /** Selectors the page could not parse, with why. */
  readonly invalid: Record<string, string>;
  /** Each listed iframe's browsing context, by `RawObservedNode.frame`; null for a frame with no window. */
  readonly frames: (string | null)[];
  /** With `roles`, the ids of the elements Playwright's role selector reads as hidden, and as `mixed` checked or pressed (`in-page/role-states.ts`). */
  readonly roles?: { readonly hidden: string[]; readonly mixedChecked: string[]; readonly mixedPressed: string[] };
  /** With `labels`, the labels of each element the reader found labelled, by id, in Playwright's label precedence (`in-page/label-precedence.ts`). */
  readonly labels?: Record<string, string[]>;
}

/** The library as one expression. */
const LIBRARY = `(() => {
  const readSemantics = ${readSemanticsFunction.toString()};
  const nodeOp = ${nodeOp.toString()};
  const activeUnder = ${activeUnder.toString()};
  const placeMasks = ${placeMasks.toString()};
  const removeMasks = ${removeMasks.toString()};
  const nextFrame = ${nextFrame.toString()};
  const actionPoint = ${actionPoint.toString()};
  const scrollNodeIntoView = ${scrollNodeIntoView.toString()};
  const framePoint = ${framePoint.toString()};
  const scrollJump = ${scrollJump.toString()};
  const closedRoots = globalThis[Symbol.for(${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)})];
  const element = (id) => {
    const registry = globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})];
    const found = registry === undefined ? undefined : registry.get(id)?.deref();
    if (found === undefined || !found.isConnected) throw new Error('Node is detached: it is no longer in the document');
    return found;
  };
  const shadowOf = (el) => el.shadowRoot ?? closedRoots?.get(el) ?? null;
  const querySelectorAll = ${querySelectorAllFunction.toString()};
  // Playwright's selector language, from the document: CSS crosses open shadow roots only, as Playwright's does.
  const queryAll = (selector) => querySelectorAll(selector, document);
  const roleStates = ${roleStatesFunction.toString()};
  const labelPrecedence = ${labelPrecedenceFunction.toString()};
  // An iframe the reader listed, by its selector: the path in the document, then the positions inside each shadow root
  // on the way, joined by ' >>> '. A separator inside an attribute value has a quote after it; the positions have none.
  const frameAt = (selector) => {
    const [outer, ...inner] = selector.split(/ >>> (?=[^"]*$)/);
    let found = document.querySelector(outer);
    for (const segment of inner) {
      let at = found === null ? null : shadowOf(found);
      for (const step of segment.split(' > ')) {
        const match = /^(.+):nth-child\\((\\d+)\\)$/.exec(step);
        const child = at === null || match === null ? undefined : at.children[Number(match[2]) - 1];
        at = child !== undefined && child.tagName.toLowerCase() === match[1] ? child : null;
      }
      found = at;
    }
    return found;
  };
  const REF_KEY = Symbol.for('e2e.observation.ref');
  const NO_ROOT = ${JSON.stringify(NO_ROOT_ELEMENT)};
  return {
    read(options, selectors, roles, labels) {
      if (document.documentElement === null) throw new Error(NO_ROOT);
      // No prototype: __proto__ is a selector too, and an entry like any other.
      const matched = Object.create(null);
      const invalid = Object.create(null);
      const keep = new Set();
      for (const selector of selectors) {
        try {
          matched[selector] = queryAll(selector);
          for (const el of matched[selector]) keep.add(el);
        } catch (error) {
          invalid[selector] = error instanceof Error ? error.message : String(error);
        }
      }
      const read = readSemantics(document.documentElement, { ...options, registry: ${JSON.stringify(REGISTRY_KEY)}, keep });
      const listed = new Set(read.ids);
      const selected = Object.create(null);
      const counts = Object.create(null);
      for (const selector in matched) {
        selected[selector] = matched[selector].map((el) => el[REF_KEY]).filter((id) => listed.has(id));
        counts[selector] = matched[selector].length;
      }
      const meta = {
        nodes: read.nodes,
        ids: read.ids,
        truncated: read.truncated,
        href: location.href,
        title: document.title,
        baseURI: document.baseURI,
        viewport: { width: innerWidth, height: innerHeight },
        selected,
        counts,
        invalid,
      };
      const registry = globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})];
      if (roles) {
        const found = roleStates(read.ids.map((id) => registry?.get(id)?.deref()), read.nodes.map((node) => node.role));
        const idsOf = (indices) => indices.map((index) => read.ids[index]);
        meta.roles = { hidden: idsOf(found.hidden), mixedChecked: idsOf(found.mixedChecked), mixedPressed: idsOf(found.mixedPressed) };
      }
      if (labels) {
        const labelled = read.ids.filter((_, index) => read.nodes[index].labels !== null);
        const found = labelPrecedence(labelled.map((id) => registry?.get(id)?.deref()));
        meta.labels = Object.fromEntries(labelled.map((id, index) => [id, found[index]]));
      }
      return [JSON.stringify(meta), ...read.frames];
    },
    queryWithin(queries) {
      return queries.map(([selector, scopes]) => {
        const ids = [];
        let unlisted = 0;
        const from = scopes.map(element);
        let found;
        try {
          // One query over every scope, as Playwright's chain runs: a position in the selector counts the matches of all of them.
          found = querySelectorAll(selector, document, from);
        } catch (error) {
          return { ids: [], unlisted: 0, invalid: error instanceof Error ? error.message : String(error) };
        }
        for (const el of found) {
          if (el[REF_KEY] === undefined) unlisted += 1;
          else ids.push(el[REF_KEY]);
        }
        return { ids, unlisted };
      });
    },
    op(id, name, args) {
      return nodeOp(element(id), name, args);
    },
    actionPoint(id, enabled, scroll) {
      return actionPoint(element(id), enabled, scroll, nodeOp);
    },
    scrollJump(id, edge, key) {
      return scrollJump(() => (id === null ? document.documentElement : element(id)), edge, id === null, key, closedRoots);
    },
    scrollNodeIntoView(id) {
      return scrollNodeIntoView(element(id), nodeOp);
    },
    focused(name, args) {
      const active = activeUnder(document, closedRoots);
      return active === null ? null : nodeOp(active, name, args);
    },
    focusedFrame() {
      const active = activeUnder(document, closedRoots);
      return active !== null && (active.localName === 'iframe' || active.localName === 'frame') ? active.contentWindow : null;
    },
    frameBox(selector, x, y) {
      const frame = frameAt(selector);
      if (frame === null) return null;
      // Through the transforms of the frame and the elements above it, the offset that point needs here.
      const mapped = framePoint(frame, typeof x === 'number' ? x : 0, typeof y === 'number' ? y : 0);
      const left = mapped.x - (typeof x === 'number' ? x : 0);
      const top = mapped.y - (typeof y === 'number' ? y : 0);
      if (typeof x !== 'number' || typeof y !== 'number') return { x: left, y: top, hit: true };
      if (!frame.checkVisibility({ visibilityProperty: true })) return { x: left, y: top, hit: false };
      let at = document.elementFromPoint(left + x, top + y);
      // Into open and closed shadow roots, where an iframe can sit inside a component.
      const closed = globalThis[Symbol.for('e2e.closedShadowRoots')];
      for (let depth = 0; at !== null && depth < 32; depth += 1) {
        const shadow = at.shadowRoot ?? closed?.get(at);
        const inner = shadow?.elementFromPoint(left + x, top + y) ?? null;
        if (inner === null || inner === at) break;
        at = inner;
      }
      return { x: left, y: top, hit: at === frame };
    },
    placeMasks(selector) {
      // A document still loading has nowhere to hang the masks: the capture is taken again of the one that replaces it.
      if (document.documentElement === null) throw new Error(NO_ROOT);
      return placeMasks(selector);
    },
    removeMasks,
    metrics() {
      const root = document.scrollingElement ?? document.documentElement;
      if (root === null) throw new Error(NO_ROOT);
      return { width: innerWidth, height: innerHeight, scrollX, scrollY, pageWidth: Math.max(root.scrollWidth, innerWidth), pageHeight: Math.max(root.scrollHeight, innerHeight), devicePixelRatio };
    },
    nextFrame,
    readyState() {
      return document.readyState;
    },
    htmlDrag(fromX, fromY, toX, toY) {
      const closed = globalThis[Symbol.for('e2e.closedShadowRoots')];
      const deepAt = (x, y) => {
        let at = document.elementFromPoint(x, y);
        for (let depth = 0; at !== null && depth < 32; depth += 1) {
          const shadow = at.shadowRoot ?? closed?.get(at);
          const inner = shadow?.elementFromPoint(x, y) ?? null;
          if (inner === null || inner === at) break;
          at = inner;
        }
        return at;
      };
      let source = deepAt(fromX, fromY);
      // An iframe's document gets its own drag; the pointer drags into it.
      if (source?.localName === 'iframe') return 'none';
      while (source !== null && source.draggable !== true) {
        const root = source.getRootNode();
        source = source.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
      }
      if (source === null) return 'none';
      const data = new DataTransfer();
      const fire = (target, type, x, y) =>
        target.dispatchEvent(new DragEvent(type, { bubbles: true, composed: true, cancelable: type !== 'dragleave' && type !== 'dragend', clientX: x, clientY: y, screenX: x, screenY: y, dataTransfer: data }));
      if (!fire(source, 'dragstart', fromX, fromY)) return 'cancelled';
      fire(source, 'drag', toX, toY);
      const target = deepAt(toX, toY);
      let result = 'refused';
      if (target !== null) {
        fire(target, 'dragenter', toX, toY);
        // A drop target accepts by cancelling dragover.
        if (!fire(target, 'dragover', toX, toY)) {
          fire(target, 'drop', toX, toY);
          result = 'dropped';
        } else fire(target, 'dragleave', toX, toY);
      }
      fire(source, 'dragend', toX, toY);
      return result;
    },
  };
})()`;

/**
 * Builds the library in the realm it is called in and answers its
 * dispatcher, a function that runs one entry by name. Each global the
 * library names is bound to the preload script's copy, or the page's own
 * where no preload ran, before the library's text, so the library sees
 * those bindings and not the page's. Building it hands neither the
 * dispatcher nor the library to any method a page can replace, and the
 * engine reaches the dispatcher only through the protocol's handle. A
 * function's behavior cannot be changed from outside it, so even a page
 * that gets hold of the dispatcher holds only what it could build itself.
 */
const LIBRARY_INSTALL = `function () {
  const pristine = ${PRISTINE};
  {
    const { ${PRISTINE_GLOBALS.join(', ')} } = pristine;
    const lib = ${LIBRARY};
    return async (name, json) => {
      const value = await lib[name](...JSON.parse(json));
      return name === 'read' || name === 'focusedFrame' ? value : JSON.stringify(value === undefined ? null : value);
    };
  }
}`;

/**
 * The function a call sends to a document whose library the engine holds a
 * handle to: the handle is the call's `this`, so the call runs only in the
 * realm that built it, and answers `no such handle` in any other. It calls
 * the dispatcher directly, through no method a page can replace.
 */
const LIBRARY_BY_HANDLE = 'function (name, json) { return this(name, json); }';

/**
 * The function a call sends when it has no handle to send: it builds the
 * library and runs one entry, as every call did before the library was
 * kept. A call falls back to it when the protocol answered an install with
 * no handle, or when the document a handle was made for changed twice in a
 * row under the call.
 */
export const LIBRARY_CALL = `async function (name, json) {
  return (${LIBRARY_INSTALL})()(name, json);
}`;

/**
 * The library's handle in each browsing context's current document, by
 * context, per connection, or the install still on its way. A navigation
 * replaces the document and its realm, and the old handle answers `no such
 * handle` there, never another document's answer: the call installs again.
 */
const libraries = new WeakMap<BidiConnection, Map<string, Promise<string | undefined>>>();

/** The handles kept for `connection`'s contexts; a context the browser destroyed drops its own. */
function librariesOf(connection: BidiConnection): Map<string, Promise<string | undefined>> {
  let kept = libraries.get(connection);
  if (kept === undefined) {
    const map = new Map<string, Promise<string | undefined>>();
    const forget = (info: BidiEventParams<'browsingContext.contextDestroyed'>): void => {
      map.delete(info.context);
      for (const child of info.children ?? []) forget(child);
    };
    connection.on('browsingContext.contextDestroyed', forget);
    libraries.set(connection, map);
    kept = map;
  }
  return kept;
}

/**
 * Builds the library in the context's current document and answers the
 * handle to it, or undefined when the protocol answered none: the caller
 * then sends the whole library with its call instead.
 */
async function installLibrary(connection: BidiConnection, context: string): Promise<string | undefined> {
  const answer = await connection.send('script.callFunction', {
    functionDeclaration: LIBRARY_INSTALL,
    target: { context },
    awaitPromise: false,
    resultOwnership: 'root',
    serializationOptions: { maxObjectDepth: 0, maxDomDepth: 0 },
  });
  if (answer.type !== 'success') return undefined;
  const handle = (answer.result as { handle?: unknown }).handle;
  return typeof handle === 'string' ? handle : undefined;
}

/** A page call that threw: its message is the page's exception text, and `realm` the document's global it threw in. */
export class PageCallError extends Error {
  constructor(
    message: string,
    readonly realm?: string,
  ) {
    super(message);
    this.name = 'PageCallError';
  }
}

interface RemoteValue {
  readonly type: string;
  readonly value?: unknown;
}

/** Runs one entry of the library in a browsing context, the top-level document of a tab or a frame's. */
export async function pageCall<K extends Exclude<keyof PageLibrary, 'read' | 'focusedFrame'>>(
  connection: BidiConnection,
  context: string,
  name: K,
  ...args: Parameters<PageLibrary[K]>
): Promise<ReturnType<PageLibrary[K]>> {
  return (await pageCallInRealm(connection, context, name, ...args)).value;
}

/**
 * `pageCall`, with the realm that answered: the global of the document the
 * call ran in, which a navigation replaces, so two calls answered in two
 * realms ran in two documents.
 */
export async function pageCallInRealm<K extends Exclude<keyof PageLibrary, 'read' | 'focusedFrame'>>(
  connection: BidiConnection,
  context: string,
  name: K,
  ...args: Parameters<PageLibrary[K]>
): Promise<{ readonly value: ReturnType<PageLibrary[K]>; readonly realm: string }> {
  const { result, realm } = await callFunctionInRealm(connection, context, name, args);
  if (result.type !== 'string' || typeof result.value !== 'string') return { value: null as ReturnType<PageLibrary[K]>, realm };
  // oxlint-disable-next-line e2e/no-unchecked-json -- the library's own JSON answer
  return { value: JSON.parse(result.value) as ReturnType<PageLibrary[K]>, realm };
}

/** The browsing context of the iframe that holds a document's focus; null when focus is in the document itself. */
export async function focusedFrame(connection: BidiConnection, context: string): Promise<string | null> {
  const result = await callFunction(connection, context, 'focusedFrame', []);
  const value = result.value as { context?: unknown } | undefined;
  return result.type === 'window' && typeof value?.context === 'string' ? value.context : null;
}

/** Reads one document of a browsing context. */
export async function pageRead(connection: BidiConnection, context: string, options: ReadOptions, selectors: readonly string[], roles = false, labels = false): Promise<ReadAnswer> {
  const result = await callFunction(connection, context, 'read', [options, selectors, roles, labels]);
  const items = result.type === 'array' && Array.isArray(result.value) ? (result.value as RemoteValue[]) : [];
  const first = items[0];
  if (first?.type !== 'string' || typeof first.value !== 'string') throw new PageCallError('the page answered the read with no data');
  // oxlint-disable-next-line e2e/no-unchecked-json -- the reader's own JSON answer; the ids and nodes alignment is checked by the caller
  const meta = JSON.parse(first.value) as Omit<ReadAnswer, 'frames'>;
  const frames = items.slice(1).map((item) => {
    const value = item.value as { context?: unknown } | undefined;
    return item.type === 'window' && typeof value?.context === 'string' ? value.context : null;
  });
  return { ...meta, frames };
}

async function callFunction(connection: BidiConnection, context: string, name: string, args: readonly unknown[]): Promise<RemoteValue> {
  return (await callFunctionInRealm(connection, context, name, args)).result;
}

/**
 * Runs one entry in the context's current document through the library's
 * handle there, installing the library first when the engine holds none
 * for the context or the one it holds was made for a document that is
 * gone. Every path runs the entry in the document the context shows when
 * the call arrives, as a call that sends the whole library does.
 */
async function callFunctionInRealm(connection: BidiConnection, context: string, name: string, args: readonly unknown[]): Promise<{ readonly result: RemoteValue; readonly realm: string }> {
  const kept = librariesOf(connection);
  const json = JSON.stringify(args);
  // Two tries: a navigation can replace the document between the install and the call once; a second time, the call sends the whole library.
  for (let tries = 0; tries < 2; tries += 1) {
    let install = kept.get(context);
    if (install === undefined) {
      install = installLibrary(connection, context);
      kept.set(context, install);
      // An install that failed leaves nothing behind for the next call to reuse.
      install.catch(() => (kept.get(context) === install ? kept.delete(context) : undefined));
    }
    const handle = await install;
    if (handle === undefined) {
      if (kept.get(context) === install) kept.delete(context);
      break;
    }
    try {
      return await sendCall(connection, context, LIBRARY_BY_HANDLE, name, json, handle);
    } catch (cause) {
      if (!(cause instanceof BidiError && cause.error === 'no such handle')) throw cause;
      if (kept.get(context) === install) kept.delete(context);
    }
  }
  return sendCall(connection, context, LIBRARY_CALL, name, json);
}

/** Sends one library call, with the library's handle as `this` when there is one. */
async function sendCall(connection: BidiConnection, context: string, declaration: string, name: string, json: string, handle?: string): Promise<{ readonly result: RemoteValue; readonly realm: string }> {
  const answer = await connection.send('script.callFunction', {
    functionDeclaration: declaration,
    target: { context },
    ...(handle === undefined ? {} : { this: { handle } }),
    arguments: [
      { type: 'string', value: name },
      { type: 'string', value: json },
    ],
    awaitPromise: true,
    resultOwnership: 'none',
    serializationOptions: { maxObjectDepth: 1, maxDomDepth: 0 },
  });
  if (answer.type === 'exception') throw new PageCallError(answer.exceptionDetails.text, answer.realm);
  return { result: answer.result as RemoteValue, realm: answer.realm };
}
