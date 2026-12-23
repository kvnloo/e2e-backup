/** What the masks cover: how many elements, and where each one is. */
export interface MaskState {
  readonly count: number;
  /** The masked elements' boxes in the viewport, as one comparable string. */
  readonly boxes: string;
  /** Whether the masks were in place, whole, on top, and over every element: false once their document is gone, or the page took one away. */
  readonly placed: boolean;
}

/**
 * Paints a black box over every element `selector` matches in the document
 * and in each open shadow root, hides the text caret, and stops animations:
 * a finite one jumps to its end, an endless one holds before its start (drawn
 * without the animation unless it fills backwards), so a field an animation
 * moves stays under the box measured for it. A scroll-driven one keeps the
 * progress its scroller gives it. Removing the masks lets an endless one go on
 * from where it was, still under the page's `animation-play-state`.
 */
export function placeMasks(selector: string): MaskState {
  const earlier = (globalThis as { e2eRemoveMasks?: () => boolean }).e2eRemoveMasks;
  if (typeof earlier === 'function') earlier();
  const elements: Element[] = [];
  const closed = (globalThis as Record<symbol, WeakMap<Element, ShadowRoot> | undefined>)[Symbol.for('e2e.closedShadowRoots')];
  const caret = new CSSStyleSheet();
  caret.replaceSync([
    '* { caret-color: transparent !important; } :is(*, #e2e#e2e#e2e) { caret-color: transparent !important; }',
    '[data-e2e-mask]::backdrop { display: none !important; } [data-e2e-mask]:is(*, #e2e#e2e#e2e)::backdrop { display: none !important; }',
  ].join(' '));
  const rawShadowRoot: ((this: Element) => ShadowRoot | null) | undefined = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot')?.get;
  const rawRect = Element.prototype.getBoundingClientRect;
  const rawGetAttribute = Element.prototype.getAttribute;
  const rawSetAttribute = Element.prototype.setAttribute;
  const shadowOf = (el: Element): ShadowRoot | null => (rawShadowRoot !== undefined ? rawShadowRoot.call(el) : el.shadowRoot) ?? closed?.get(el) ?? null;
  const styleOf = (el: Element): CSSStyleDeclaration | undefined => {
    for (let proto: object | null = Reflect.getPrototypeOf(el); proto !== null; proto = Reflect.getPrototypeOf(proto)) {
      const get: ((this: Element) => CSSStyleDeclaration) | undefined = Object.getOwnPropertyDescriptor(proto, 'style')?.get;
      if (get !== undefined) return get.call(el);
    }
    return undefined;
  };
  const adopted: (Document | ShadowRoot)[] = [];
  const visit = (root: Document | ShadowRoot): void => {
    adopted.push(root);
    elements.push(...root.querySelectorAll(selector));
    for (const element of root.querySelectorAll('*')) {
      const shadow = shadowOf(element);
      if (shadow !== null) visit(shadow);
    }
  };
  visit(document);

  const held: { readonly animation: Animation; readonly time: CSSNumberish | null; readonly rate: number }[] = [];
  const inline: { readonly element: Element; readonly style: CSSStyleDeclaration; readonly value: string; readonly text: string; readonly written: string | null }[] = [];
  const layer = document.createElement('div');
  const undo = (measure?: () => void): void => {
    for (const root of adopted) root.adoptedStyleSheets = root.adoptedStyleSheets.filter((sheet) => sheet !== caret);
    for (const { element, style, value, text, written } of inline) {
      if (rawGetAttribute.call(element, 'style') === written) rawSetAttribute.call(element, 'style', text);
      else if (style.getPropertyValue('caret-color') === 'transparent' && style.getPropertyPriority('caret-color') === 'important') style.setProperty('caret-color', value, 'important');
    }
    layer.remove();
    try {
      measure?.();
    } finally {
      for (const { animation, time, rate } of held) {
        try {
          animation.playbackRate = rate;
          if (time !== null) animation.currentTime = time;
        } catch {
        }
      }
    }
  };
  try {
    for (const root of adopted) root.adoptedStyleSheets = [...root.adoptedStyleSheets, caret];
    for (const root of adopted) {
      for (const element of root.querySelectorAll('[style]')) {
        const style = styleOf(element);
        if (style === undefined) continue;
        const value = style.getPropertyValue('caret-color');
        if (style.getPropertyPriority('caret-color') !== 'important' || value === 'transparent') continue;
        const text = rawGetAttribute.call(element, 'style') ?? '';
        style.setProperty('caret-color', 'transparent', 'important');
        inline.push({ element, style, value, text, written: rawGetAttribute.call(element, 'style') });
      }
    }
    const animations = new Set<Animation>();
    for (const root of adopted) {
      for (const animation of root.getAnimations()) animations.add(animation);
    }
    for (const animation of animations) {
      if (animation.effect === null || animation.playbackRate === 0) continue;
      if (typeof ScrollTimeline === 'function' && animation.timeline instanceof ScrollTimeline) continue;
      const end = animation.effect.getComputedTiming().endTime;
      try {
        if (Number.isFinite(Number(end))) {
          animation.finish();
        } else {
          const time = animation.currentTime;
          const start = animation.startTime;
          if (animation.pending && start !== null && animation.playState !== 'paused') animation.startTime = start;
          held.push({ animation, time, rate: animation.playbackRate });
          animation.currentTime = -1;
          animation.playbackRate = 0;
        }
      } catch {
      }
    }

    const important = (declarations: readonly string[]): string => declarations.map((declaration) => `${declaration} !important;`).join(' ');
    const popover = elements.length > 0 && typeof layer.showPopover === 'function';
    if (popover) {
      layer.popover = 'manual';
      layer.setAttribute('data-e2e-mask', '');
    }
    layer.style.cssText = important([
      'all: initial',
      'display: block',
      'position: fixed',
      'inset: 0',
      'width: 100%',
      'height: 100%',
      'margin: 0',
      'border: 0',
      'padding: 0',
      'background: transparent',
      'overflow: visible',
      'opacity: 1',
      'visibility: visible',
      'z-index: 2147483647',
      'pointer-events: none',
    ]);
    document.documentElement.append(layer);
    let covered = true;
    if (popover) {
      layer.showPopover();
    } else if (elements.length > 0) {
      try {
        covered = document.querySelector('dialog:modal, :fullscreen') === null;
      } catch {
        covered = false;
      }
    }
    const zoom = (layer as { readonly currentCSSZoom?: number }).currentCSSZoom ?? 1;
    const boxes: string[] = [];
    for (const element of elements) {
      const { x, y, width, height } = rawRect.call(element);
      boxes.push([x, y, width, height].map(Math.round).join(','));
      const box = document.createElement('div');
      box.style.cssText = important(['all: initial', 'display: block', 'position: fixed', `left: ${x / zoom}px`, `top: ${y / zoom}px`, `width: ${width / zoom}px`, `height: ${height / zoom}px`, 'background: #000000', 'opacity: 1', 'visibility: visible']);
      layer.append(box);
      const drawn = box.getBoundingClientRect();
      covered &&= drawn.left <= x + 1 && drawn.top <= y + 1 && drawn.right >= x + width - 1 && drawn.bottom >= y + height - 1;
    }
    const painted = layer.outerHTML;
    Reflect.set(globalThis, 'e2eRemoveMasks', (measure?: () => void): boolean => {
      const whole = layer.parentNode === document.documentElement && (!popover || layer.matches(':popover-open')) && layer.outerHTML === painted;
      Reflect.deleteProperty(globalThis, 'e2eRemoveMasks');
      undo(measure);
      return whole;
    });
    return { count: elements.length, boxes: boxes.join(';'), placed: covered };
  } catch (cause) {
    undo();
    throw cause;
  }
}

/** Takes the masks away, and says what `selector` matches now: an element that appeared or moved since was not under one. */
export function removeMasks(selector: string): MaskState {
  const remove = (globalThis as { e2eRemoveMasks?: (measure: () => void) => boolean }).e2eRemoveMasks;
  const boxes: string[] = [];
  const closed = (globalThis as Record<symbol, WeakMap<Element, ShadowRoot> | undefined>)[Symbol.for('e2e.closedShadowRoots')];
  const rawShadowRoot: ((this: Element) => ShadowRoot | null) | undefined = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot')?.get;
  const rawRect = Element.prototype.getBoundingClientRect;
  const shadowOf = (el: Element): ShadowRoot | null => (rawShadowRoot !== undefined ? rawShadowRoot.call(el) : el.shadowRoot) ?? closed?.get(el) ?? null;
  const visit = (root: Document | ShadowRoot): void => {
    for (const element of root.querySelectorAll(selector)) {
      const { x, y, width, height } = rawRect.call(element);
      boxes.push([x, y, width, height].map(Math.round).join(','));
    }
    for (const element of root.querySelectorAll('*')) {
      const shadow = shadowOf(element);
      if (shadow !== null) visit(shadow);
    }
  };
  let measured = false;
  const measure = (): void => {
    if (measured) return;
    measured = true;
    visit(document);
  };
  const placed = typeof remove === 'function' && remove(measure) === true;
  measure();
  return { count: boxes.length, boxes: boxes.join(';'), placed };
}

