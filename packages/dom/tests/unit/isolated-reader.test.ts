import { describe, expect, it } from 'vitest';
import { CLOSED_SHADOW_ROOTS_KEY } from '../../src/document-scripts.ts';
import { isolatedReader } from '../helpers/isolated-reader.ts';

const recordIn = (world: object) => Reflect.get(world, Symbol.for(CLOSED_SHADOW_ROOTS_KEY)) as WeakMap<object, unknown> & { readonly count: number } | undefined;

describe('closed shadow roots recorded in an isolated world', () => {
  it('records each closed root once under its host, however often the scripts run', () => {
    const { isolated, Element, install } = isolatedReader();
    install();
    const before = new Element();
    const beforeRoot = before.attachShadow({ mode: 'closed' });
    const record = recordIn(isolated)!;
    install();
    const after = new Element();
    const afterRoot = after.attachShadow({ mode: 'closed' });
    const open = new Element();
    open.attachShadow({ mode: 'open' });
    expect(recordIn(isolated)).toBe(record);
    expect([record.get(before), record.get(after), record.get(open), record.count]).toEqual([beforeRoot, afterRoot, undefined, 2]);
  });

  it('keeps one record when its script runs again before the hook, and when another channel installs both', () => {
    const { isolated, Element, receive, install } = isolatedReader();
    receive();
    install();
    const { attachShadow } = Element.prototype;
    install('other');
    expect(Element.prototype.attachShadow).toBe(attachShadow);
    const host = new Element();
    const root = host.attachShadow({ mode: 'closed' });
    expect([recordIn(isolated)!.get(host), recordIn(isolated)!.count]).toEqual([root, 1]);
  });

  it('ignores an announcement that carries no shadow root', () => {
    const { isolated, performance, FocusEvent, install } = isolatedReader();
    install();
    const host = {};
    performance.dispatchEvent(new FocusEvent('channel:closed-root', { relatedTarget: { host } }));
    expect([recordIn(isolated)!.has(host), recordIn(isolated)!.count]).toEqual([false, 0]);
  });

  it('has no record while a paused page drops events, and a complete one after the replay', () => {
    const { isolated, performance, Element, install, replay } = isolatedReader();
    performance.paused = true;
    install();
    const host = new Element();
    const root = host.attachShadow({ mode: 'closed' });
    replay();
    expect(recordIn(isolated)).toBeUndefined();
    performance.paused = false;
    replay();
    replay();
    expect([recordIn(isolated)!.get(host), recordIn(isolated)!.count]).toEqual([root, 1]);
  });
});

describe('onclick handlers asked for from an isolated world', () => {
  it('answers from the property as it is now, and hands no element to page code that replaced instanceof, onclick, or relatedTarget', () => {
    const { isolated, HTMLElement, FocusEvent, install } = isolatedReader();
    install();
    const hasOnclick = Reflect.get(isolated, Symbol.for('e2e.hasOnclick')) as (el: object) => boolean;
    const el = new HTMLElement();
    const handed: unknown[] = [];
    const native = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'onclick')!;
    Object.defineProperty(HTMLElement, Symbol.hasInstance, { value: (target: unknown) => handed.push(target) > 0 });
    Object.defineProperty(HTMLElement.prototype, 'onclick', {
      ...native,
      get() {
        handed.push(this);
        return () => undefined;
      },
    });
    Object.defineProperty(FocusEvent.prototype, 'relatedTarget', {
      get() {
        handed.push(this);
        return null;
      },
    });
    expect(hasOnclick(el)).toBe(false);
    Reflect.set(el, 'onclick', () => undefined);
    expect(hasOnclick(el)).toBe(true);
    Reflect.set(el, 'onclick', null);
    expect(hasOnclick(el)).toBe(false);
    expect(hasOnclick({})).toBe(false);
    expect(handed).toEqual([]);
  });
});
