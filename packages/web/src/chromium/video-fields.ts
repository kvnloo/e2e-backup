import { ConfigurationError, EngineError, withTimeout } from '@e2e-dev/core/engine';
import type { Session } from './cdp/connection.ts';
import { translateCdpError } from './errors.ts';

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

  const inspect = () => {
    if (!document.adoptedStyleSheets.includes(sheet) || sheet.disabled || sheet.cssRules.length !== 1 || sheet.cssRules[0]?.cssText !== rule) return 'The mask stylesheet changed';
    if (document.querySelector('iframe, frame, object, embed, fencedframe')) return 'The page contains embedded content';
    if (document.querySelector(':active-view-transition')) return 'A view transition is active';
    for (const field of document.querySelectorAll(selector)) {
      if (picker && field instanceof HTMLSelectElement && getComputedStyle(field, '::picker(select)').opacity !== '0') return 'A select picker is visible';
      if (getComputedStyle(field).opacity === '0') continue;
      cancelFade(field);
      if (getComputedStyle(field).opacity !== '0') return 'A form control overrides the mask';
    }
    return null;
  };
  const check = () => {
    try {
      failure ??= inspect();
    } catch {
      failure = false;
    }
    return failure;
  };
  let animation: number;
  const watch = () => {
    if (check() === null) animation = requestAnimationFrame(watch);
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
    return failure;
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

export async function recordMaskedFields(session: Session, quality: number, fps: number, frame: (jpeg: Buffer) => Promise<void>) {
  let failure: Error | undefined;
  const fail = (cause: unknown) => { failure ??= translateCdpError(cause, 'Video field masking'); };
  const detach = [
    session.on('Page.frameAttached', () => fail(withheld('An embedded frame was attached'))),
    session.on('Page.frameNavigated', () => fail(withheld('The document changed'))),
  ];
  let objectId: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;
  let stopping = false;

  async function check(id: string, remove: boolean): Promise<void> {
    const reply = await bounded(session.send('Runtime.callFunctionOn', {
      objectId: id, functionDeclaration: 'function(stop) { return this(stop); }', arguments: [{ value: remove }], returnByValue: true,
    }));
    if (reply.exceptionDetails) throw new Error(remove ? 'Could not remove the video field mask.' : 'Could not check the video field mask.');
    if (typeof reply.result.value === 'string') throw withheld(reply.result.value);
    if (reply.result.value !== null) throw new Error('Could not inspect the masked controls.');
  }

  async function removeMask(): Promise<void> {
    if (!objectId) return;
    const id = objectId;
    objectId = undefined;
    try {
      await check(id, true);
    } catch (cause) {
      fail(cause);
      if (!(cause instanceof ConfigurationError)) await check(id, true).catch(fail);
    } finally {
      void session.send('Runtime.releaseObject', { objectId: id }).catch(() => undefined);
    }
  }

  async function stop({ closed, discard }: { closed?: boolean; discard?: boolean }): Promise<Error | undefined> {
    stopping = true;
    clearTimeout(timer);
    if (closed) fail(withheld('The active tab closed'));
    await pending;
    if (!discard && !failure) await sample().catch(fail);
    await removeMask();
    for (const off of detach) off();
    return failure;
  }

  async function sample(): Promise<void> {
    const start = performance.now();
    if (failure) return;
    if (!objectId) throw new Error('Missing video field mask.');
    await check(objectId, false);
    await checkDocument(session);
    const shot = await bounded(session.send('Page.captureScreenshot', { format: 'jpeg', quality }));
    await checkDocument(session);
    await check(objectId, false);
    if (failure) return;
    await bounded(frame(Buffer.from(shot.data, 'base64')));
    if (!stopping) {
      timer = setTimeout(() => { pending = sample().catch(fail); }, Math.max(0, 1000 / fps - (performance.now() - start)));
    }
  }

  try {
    const { frameTree } = await bounded(session.send('Page.getFrameTree'));
    if (frameTree.childFrames?.length) throw withheld('The page contains an embedded frame');
    const { executionContextId } = await bounded(session.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: '__e2e_video_fields__' }));
    const { exceptionDetails } = await bounded(session.send('Runtime.evaluate', {
      contextId: executionContextId, expression: `(${installFieldMask.toString()})()`,
    }).then(reply => {
      objectId = reply.result.objectId;
      if (stopping) void removeMask();
      return reply;
    }));
    if (exceptionDetails || !objectId) throw new Error('Could not install video field masking.');
    await sample();
    if (failure) throw failure;
    return stop;
  } catch (cause) {
    const error = failure ?? translateCdpError(cause, 'Video field masking');
    await stop({ discard: true });
    throw error;
  }
}
