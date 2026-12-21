import { ConfigurationError, EngineError, withTimeout } from '@e2e-dev/core/engine';
import type { Session } from './cdp/connection.ts';
import { isDisconnectedError, isNavigationRaceError, translateCdpError } from './errors.ts';
import { newObjectGroup } from './page.ts';

function prepareFieldMask(install: typeof installFieldMask) {
  let mask: ReturnType<typeof installFieldMask> | undefined;
  let stopped = false;
  return (stop: boolean, capturing: boolean) => {
    if (stop) {
      stopped = true;
      return mask?.(true, false) ?? null;
    }
    if (stopped) return false;
    mask ??= install();
    return mask(false, capturing);
  };
}

function installFieldMask() {
  const sheet = new CSSStyleSheet();
  const selector = 'input, textarea, select';
  const picker = CSS.supports('selector(select::picker(select))');
  const targets = picker ? `${selector}, select::picker(select)` : selector;
  sheet.replaceSync(`${targets} { opacity: 0 !important; }`);
  const rule = sheet.cssRules[0]!.cssText;
  let failure: string | false | null = null;

  const cancelFade = (field: Element) => {
    for (const animation of field.getAnimations()) {
      if (animation instanceof CSSTransition && animation.transitionProperty === 'opacity') animation.cancel();
    }
  };

  const overlap = (a: DOMRect, b: DOMRect) => {
    const left = Math.max(a.left, b.left, 0);
    const right = Math.min(a.right, b.right, innerWidth);
    const top = Math.max(a.top, b.top, 0);
    const bottom = Math.min(a.bottom, b.bottom, innerHeight);
    if (left >= right || top >= bottom) return;
    return { x: (left + right) / 2, y: (top + bottom) / 2 };
  };
  const inView = (r: DOMRect) => r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
  const fields = Array.from(document.querySelectorAll(selector), field => ({ field, rect: field.getBoundingClientRect() }))
    .filter(({ rect }) => inView(rect));
  const overlaps: { target: Element; field: Element }[] = [];
  for (const target of fields.length ? document.querySelectorAll('body *') : []) {
    if (target.matches(selector)) continue;
    const bounds = target.getBoundingClientRect();
    if (!inView(bounds)) continue;
    for (const { field, rect } of fields) {
      const point = overlap(bounds, rect);
      if (!point || target.contains(field)) continue;
      if (target.contains(document.elementFromPoint(point.x, point.y))) overlaps.push({ target, field });
    }
  }

  const layers: Animation[] = [];
  const preserveTargets = () => {
    for (const layer of layers.splice(0)) layer.cancel();
    for (const { target, field } of overlaps) {
      const point = overlap(target.getBoundingClientRect(), field.getBoundingClientRect());
      if (!point || document.elementFromPoint(point.x, point.y) !== field) continue;
      for (let node: Element | null = target; node && !node.contains(field); node = node.parentElement) {
        const lift = getComputedStyle(node).position === 'static'
          ? { position: ['relative', 'relative'], inset: ['auto', 'auto'], zIndex: ['1', '1'] }
          : { zIndex: ['1', '1'] };
        const layer = node.animate(lift, { fill: 'both' });
        layer.finish();
        if (target.contains(document.elementFromPoint(point.x, point.y))) {
          layers.push(layer);
          break;
        }
        layer.cancel();
      }
    }
  };

  const inspect = () => {
    if (!document.adoptedStyleSheets.includes(sheet) || sheet.disabled || sheet.cssRules.length !== 1 || sheet.cssRules[0]?.cssText !== rule) return 'The mask stylesheet changed';
    if (document.querySelector('iframe, frame, object, embed, fencedframe')) return 'The page contains embedded content';
    if (document.querySelector(':active-view-transition')) return 'A view transition is active';
    for (const field of document.querySelectorAll(selector)) {
      if (picker && field instanceof HTMLSelectElement) {
        const dropdown = field.size === 1 || (field.size === 0 && !field.multiple);
        if (dropdown && getComputedStyle(field, '::picker(select)').opacity !== '0') return 'A select picker is visible';
      }
      if (getComputedStyle(field).opacity !== '0') {
        cancelFade(field);
        if (getComputedStyle(field).opacity !== '0') return 'A form control overrides the mask';
      }
    }
    return null;
  };
  const check = (layoutChanged = false) => {
    try {
      failure ??= inspect();
      if (layoutChanged && failure === null) preserveTargets();
    } catch {
      failure = false;
    }
    return failure;
  };
  const changed = () => { check(true); };
  const events = new AbortController();
  if (overlaps.length) {
    for (const name of ['scroll', 'resize', 'pointerover', 'pointerout', 'focusin', 'focusout', 'input']) {
      window.addEventListener(name, changed, { capture: true, signal: events.signal });
    }
  }
  const watch = () => {
    if (check() === null) animation = requestAnimationFrame(watch);
  };
  let removed: Set<Element> | undefined;
  const observer = new MutationObserver((changes) => {
    if (removed) {
      for (const change of changes) {
        for (const node of change.removedNodes) {
          if (!(node instanceof Element)) continue;
          removed.add(node);
          for (const child of node.querySelectorAll('*')) removed.add(child);
        }
      }
    }
    changed();
  });
  observer.observe(document, { subtree: true, childList: true, attributes: true });
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  changed();
  let animation = requestAnimationFrame(watch);
  return (stop: boolean, capturing: boolean) => {
    check();
    const detached = removed;
    removed = capturing ? new Set() : undefined;
    if (stop) {
      cancelAnimationFrame(animation);
      observer.disconnect();
      events.abort();
      for (const layer of layers) layer.cancel();
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(item => item !== sheet);
      for (const field of document.querySelectorAll(selector)) cancelFade(field);
    }
    return failure ?? (!stop && detached?.size ? Array.from(detached) : null);
  };
}

function bounded<T>(work: Promise<T>): Promise<T> {
  return withTimeout(work, 2_000, () => new EngineError('OPERATION_TIMEOUT', 'Timed out checking video field masking.', { retryable: false }));
}

function withheld(reason: string): ConfigurationError {
  return new ConfigurationError('POLICY_DENIED', `Recording withheld because video field masking failed. ${reason}.`);
}

async function checkDocument(session: Session): Promise<void> {
  const { documents, strings } = await bounded(session.send('DOMSnapshot.captureSnapshot', { computedStyles: [] }));
  const document = documents[0];
  if (documents.length !== 1 || !document) throw withheld('The page must contain a single document');
  const roots = document.nodes.shadowRootType;
  if (roots?.value.some(index => strings[index] !== 'user-agent')) throw withheld('The page contains a shadow tree');
}

async function checkDetachedShadowHosts(session: Session, objectId: string): Promise<void> {
  const { result, exceptionDetails } = await session.send('Runtime.getProperties', { objectId, ownProperties: true });
  const nodes = result.filter(property => property.name !== 'length');
  if (exceptionDetails || result.find(property => property.name === 'length')?.value?.value !== nodes.length) {
    throw new Error('Could not inspect removed elements during video capture.');
  }
  const checkHost = async (id: string | undefined) => {
    if (!id) throw new Error('Could not inspect a removed element during video capture.');
    const { node } = await session.send('DOM.describeNode', { objectId: id, depth: 0 });
    if (node.shadowRoots?.some(root => root.shadowRootType !== 'user-agent')) throw withheld('The page contains a shadow tree');
  };
  const batchSize = 64;
  for (let start = 0; start < nodes.length; start += batchSize) {
    await Promise.all(nodes.slice(start, start + batchSize).map(({ value }) => checkHost(value?.objectId)));
  }
}

function invalidated(reason: string, failure?: Error): Error {
  if (!failure || isDisconnectedError(failure.cause) || isNavigationRaceError(failure.cause)) return withheld(reason);
  return failure;
}

export function maskStartupError(session: Session, cause: unknown): Error {
  const error = translateCdpError(cause, 'Video field masking');
  return session.isTargetDetached() ? invalidated('The active tab closed', error) : error;
}

export async function recordMaskedFields(
  session: Session,
  quality: number,
  fps: number,
  frame: (jpeg: Buffer) => Promise<void>,
  deferred: Set<() => Promise<void>>,
) {
  let failure: Error | undefined;
  const fail = (cause: unknown) => { failure ??= translateCdpError(cause, 'Video field masking'); };
  const invalidate = (reason: string) => { failure = invalidated(reason, failure); };
  let context: number | undefined;
  let retired = false;
  const detach = [
    session.onDetach(() => { retired = true; }),
    session.on('Runtime.executionContextDestroyed', ({ executionContextId }) => {
      if (executionContextId === context) retired = true;
    }),
    session.on('Runtime.executionContextsCleared', () => { if (context !== undefined) retired = true; }),
    session.on('Page.frameAttached', () => invalidate('An embedded frame was attached')),
    session.on('Page.frameNavigated', () => invalidate('The document changed')),
  ];
  let objectId: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;
  let stopping = false;
  const maskGroup = newObjectGroup();

  function releaseMask(): void {
    if (!stopping || objectId || !detach.length) return;
    for (const off of detach.splice(0)) off();
    void session.send('Runtime.releaseObjectGroup', { objectGroup: maskGroup }).catch(() => undefined);
  }

  async function check(id: string, phase: 'before' | 'after' | 'remove'): Promise<void> {
    const objectGroup = newObjectGroup();
    try {
      const { result, exceptionDetails } = await bounded(session.send('Runtime.callFunctionOn', {
        objectId: id, objectGroup, functionDeclaration: 'function(stop, capturing) { return this(stop, capturing); }',
        arguments: [{ value: phase === 'remove' }, { value: phase === 'before' }],
      }));
      if (exceptionDetails) throw new Error(phase === 'remove' ? 'Could not remove the video field mask.' : 'Could not check the video field mask.');
      if (phase === 'remove' && result.value === false) return fail(new Error('Could not inspect the masked controls.'));
      if (typeof result.value === 'string') throw withheld(result.value);
      if (result.subtype === 'array' && result.objectId) return await bounded(checkDetachedShadowHosts(session, result.objectId));
      if (result.value !== null) throw new Error('Could not inspect the masked controls.');
    } finally {
      void session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
    }
  }

  async function restore(): Promise<void> {
    if (!objectId) return;
    const id = objectId;
    try {
      await check(id, 'remove');
    } catch (cause) {
      if (!(cause instanceof ConfigurationError) && !retired) throw cause;
      fail(cause);
    }
    objectId = undefined;
    releaseMask();
  }

  async function removeMask(): Promise<void> {
    if (deferred.has(restore)) return;
    try {
      await restore();
    } catch (cause) {
      fail(cause);
      await restore().catch(() => { if (stopping) deferred.add(restore); });
    }
  }

  async function stop({ closed, discard }: { closed?: boolean; discard?: boolean }): Promise<Error | undefined> {
    stopping = true;
    clearTimeout(timer);
    await pending;
    if (!closed && !discard && !failure) await sample().catch(fail);
    await removeMask();
    if (closed || session.isTargetDetached()) invalidate('The active tab closed');
    releaseMask();
    return failure;
  }

  async function sample(): Promise<void> {
    const start = performance.now();
    if (failure) return;
    if (!objectId) throw new Error('Missing video field mask.');
    await check(objectId, 'before');
    await checkDocument(session);
    const shot = await bounded(session.send('Page.captureScreenshot', { format: 'jpeg', quality }));
    await checkDocument(session);
    await check(objectId, 'after');
    if (failure) return;
    await bounded(frame(Buffer.from(shot.data, 'base64')));
    if (!stopping) {
      timer = setTimeout(() => {
        pending = sample().catch(fail).then(() => failure ? removeMask() : undefined);
      }, Math.max(0, 1000 / fps - (performance.now() - start)));
    }
  }

  try {
    const { frameTree } = await bounded(session.send('Page.getFrameTree'));
    if (frameTree.childFrames?.length) throw withheld('The page contains an embedded frame');
    const { executionContextId } = await bounded(session.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: '__e2e_video_fields__' }));
    context = executionContextId;
    const { result, exceptionDetails } = await bounded(session.send('Runtime.evaluate', {
      contextId: executionContextId, objectGroup: maskGroup,
      expression: `(${prepareFieldMask.toString()})(${installFieldMask.toString()})`,
    }));
    if (exceptionDetails || result.type !== 'function' || !result.objectId) throw new Error('Could not install video field masking.');
    objectId = result.objectId;
    await sample();
    if (failure) throw failure;
    return stop;
  } catch (cause) {
    const error = failure ?? translateCdpError(cause, 'Video field masking');
    await stop({ discard: true });
    throw error;
  }
}
