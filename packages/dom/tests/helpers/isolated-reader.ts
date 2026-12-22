import { isolatedReaderScripts } from '../../src/document-scripts.ts';

class FakeShadowRoot extends EventTarget {
  readonly host: FakeElement;
  readonly #mode: string;
  constructor(host: FakeElement, mode: string) {
    super();
    this.host = host;
    this.#mode = mode;
  }
  get mode(): string {
    return this.#mode;
  }
}

class FakeElement extends EventTarget {
  attachShadow(init: { readonly mode: string }): FakeShadowRoot {
    return new FakeShadowRoot(this, init.mode);
  }
}

class FakeFocusEvent extends Event {
  readonly #relatedTarget: unknown;
  constructor(type: string, init: EventInit & { readonly relatedTarget: unknown }) {
    super(type, init);
    this.#relatedTarget = init.relatedTarget;
  }
  get relatedTarget(): unknown {
    return this.#relatedTarget;
  }
}

class PausablePerformance extends EventTarget {
  paused = false;
  currentEvent: Event | undefined;
  override dispatchEvent(event: Event): boolean {
    if (this.paused) return true;
    const previous = this.currentEvent;
    this.currentEvent = event;
    try {
      return super.dispatchEvent(event);
    } finally {
      this.currentEvent = previous;
    }
  }
}

export function isolatedReader(page: Readonly<Record<string, unknown>> = {}) {
  const performance = new PausablePerformance();
  const Element = class extends FakeElement {};
  const FocusEvent = class extends FakeFocusEvent {};
  Object.defineProperty(FocusEvent.prototype, 'relatedTarget', Object.getOwnPropertyDescriptor(FakeFocusEvent.prototype, 'relatedTarget')!);
  const HTMLElement = class extends Element {
    #onclick: unknown = null;
    get onclick(): unknown {
      return this.#onclick;
    }
    set onclick(handler: unknown) {
      this.#onclick = typeof handler === 'function' ? handler : null;
    }
  };
  const shared = { performance, FocusEvent, EventTarget: PausablePerformance, Element, HTMLElement, ShadowRoot: FakeShadowRoot, HTMLDialogElement: undefined, ...page };
  const main: object = { ...shared, Event, Reflect, Object };
  const isolated: object = { ...shared };
  const run = (world: object, source: string) => void new Function('globalThis', `with (globalThis) { ${source} }`)(world);
  const receive = (channel = 'channel', queryChannel = 'query') => run(isolated, isolatedReaderScripts(channel, queryChannel).receiver);
  const hook = (channel = 'channel', queryChannel = 'query') => run(main, isolatedReaderScripts(channel, queryChannel).hook);
  return {
    isolated,
    performance,
    Element,
    HTMLElement,
    FocusEvent,
    receive,
    install: (channel?: string, queryChannel?: string) => {
      receive(channel, queryChannel);
      hook(channel, queryChannel);
    },
    replay: () => run(isolated, isolatedReaderScripts('channel', 'query').replay),
  };
}
