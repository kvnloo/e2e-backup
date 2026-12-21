import { withTimeout } from '@e2e-dev/core/engine';
import type { Session } from './cdp/connection.ts';

function installFieldMask() {
  const sheet = new CSSStyleSheet();
  const selector = 'input, textarea, select';
  const picker = CSS.supports('selector(select::picker(select))');
  const targets = picker ? `${selector}, select::picker(select)` : selector;
  sheet.replaceSync(`${targets} { opacity: 0 !important; }`);
  const rule = sheet.cssRules[0]!.cssText;
  let intact = true;

  const cancelFade = (field: Element) => {
    for (const animation of field.getAnimations()) {
      if (animation instanceof CSSTransition && animation.transitionProperty === 'opacity') animation.cancel();
    }
  };

  const check = () => {
    try {
      if (!document.adoptedStyleSheets.includes(sheet) || sheet.disabled || sheet.cssRules.length !== 1 || sheet.cssRules[0]?.cssText !== rule) intact = false;
      if (document.querySelector('iframe, frame, object, embed, fencedframe, :active-view-transition')) intact = false;
      for (const field of document.querySelectorAll(selector)) {
        if (picker && field instanceof HTMLSelectElement && getComputedStyle(field, '::picker(select)').opacity !== '0') intact = false;
        if (getComputedStyle(field).opacity === '0') continue;
        cancelFade(field);
        if (getComputedStyle(field).opacity !== '0') intact = false;
      }
    } catch {
      intact = false;
    }
    return intact;
  };
  let animation: number;
  const watch = () => {
    if (check()) animation = requestAnimationFrame(watch);
  };
  const observer = new MutationObserver(check);
  observer.observe(document, { subtree: true, childList: true, attributes: true });
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  watch();
  return (stop: boolean) => {
    check();
    if (stop) {
      cancelAnimationFrame(animation);
      observer.disconnect();
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(item => item !== sheet);
      for (const field of document.querySelectorAll(selector)) cancelFade(field);
    }
    return intact;
  };
}

function bounded<T>(work: Promise<T>): Promise<T> {
  return withTimeout(work, 2_000, () => new Error('Timed out checking video field masking.'));
}

async function singleDocument(session: Session): Promise<boolean> {
  const { documents, strings } = await bounded(session.send('DOMSnapshot.captureSnapshot', { computedStyles: [] }));
  const document = documents[0];
  if (documents.length !== 1 || !document) return false;
  const roots = document.nodes.shadowRootType;
  return !roots?.value.some(index => strings[index] !== 'user-agent');
}

export async function recordMaskedFields(session: Session, quality: number, fps: number, frame: (jpeg: Buffer) => Promise<void>): Promise<(captureLast: boolean) => Promise<boolean>> {
  let valid = true;
  const invalidate = () => { valid = false; };
  const detach = [session.on('Page.frameAttached', invalidate), session.on('Page.frameNavigated', invalidate)];
  let objectId: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;
  let stopping = false;

  async function check(remove = false): Promise<boolean> {
    if (!objectId) return false;
    const reply = await bounded(session.send('Runtime.callFunctionOn', {
      objectId, functionDeclaration: 'function(stop) { return this(stop); }', arguments: [{ value: remove }], returnByValue: true,
    }));
    return valid && !reply.exceptionDetails && reply.result.value === true;
  }

  async function removeMask(): Promise<boolean> {
    const covered = await check(true).catch(() => false);
    if (objectId) void session.send('Runtime.releaseObject', { objectId }).catch(() => undefined);
    return covered;
  }

  async function stop(captureLast: boolean): Promise<boolean> {
    stopping = true;
    clearTimeout(timer);
    await pending;
    if (captureLast && valid) await sample().catch(invalidate);
    const covered = objectId ? await removeMask() : false;
    for (const off of detach) off();
    return covered && valid;
  }

  async function sample(): Promise<void> {
    const start = performance.now();
    if (!await check() || !await singleDocument(session)) throw new Error('Unverified video field masking.');
    const shot = await bounded(session.send('Page.captureScreenshot', { format: 'jpeg', quality }));
    if (!await singleDocument(session) || !await check()) throw new Error('Unverified video field masking.');
    await bounded(frame(Buffer.from(shot.data, 'base64')));
    if (!stopping) {
      timer = setTimeout(() => { pending = sample().catch(invalidate); }, Math.max(0, 1000 / fps - (performance.now() - start)));
    }
  }

  try {
    const { frameTree } = await bounded(session.send('Page.getFrameTree'));
    if (frameTree.childFrames?.length) throw new Error('Cannot mask nested frames.');
    const { executionContextId } = await bounded(session.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: '__e2e_video_fields__' }));
    const { exceptionDetails } = await bounded(session.send('Runtime.evaluate', {
      contextId: executionContextId, expression: `(${installFieldMask.toString()})()`,
    }).then(reply => {
      objectId = reply.result.objectId;
      if (stopping && objectId) void removeMask();
      return reply;
    }));
    if (exceptionDetails || !objectId) throw new Error('Could not install video field masking.');
    await sample();
    return stop;
  } catch (error) {
    await stop(false);
    throw error;
  }
}
