/*
 * A small DOM double, just enough to run the real ChatWidget class under vitest without a
 * browser: elements, text, attributes, listeners, focus, a shadow root and simple selectors
 * (`tag`, `.class`, `[attr]`, `[attr="v"]`, combinations, comma lists). Layout is not modelled.
 */

type Listener = (event: FakeEvent) => void;

export interface FakeEvent {
  type: string;
  target: FakeElement;
  currentTarget: FakeElement;
  key?: string;
  shiftKey?: boolean;
  isComposing?: boolean;
  defaultPrevented: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

export class FakeText {
  parent: FakeElement | null = null;
  constructor(public data: string) {}
  get textContent(): string {
    return this.data;
  }
}

type FakeChild = FakeElement | FakeText;

interface SimpleSelector {
  tag: string | null;
  classes: string[];
  attrs: { name: string; value: string | null }[];
}

function parseSelector(selector: string): SimpleSelector[] {
  return selector.split(',').map((raw) => {
    const part = raw.trim();
    const tag = /^[a-z][a-z0-9-]*/i.exec(part)?.[0]?.toLowerCase() ?? null;
    const classes = [...part.matchAll(/\.([\w-]+)/g)].map((m) => m[1] ?? '');
    const attrs = [...part.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)].map((m) => ({
      name: m[1] ?? '',
      value: m[2] ?? null,
    }));
    return { tag, classes, attrs };
  });
}

export class FakeElement {
  readonly tagName: string;
  parent: FakeElement | null = null;
  children: FakeChild[] = [];
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Listener[]>();
  readonly style = { setProperty: (): void => undefined };
  className = '';
  hidden = false;
  disabled = false;
  value = '';
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  shadow: FakeElement | null = null;
  adoptedStyleSheets: unknown[] = [];

  constructor(
    readonly doc: FakeDocument,
    tag: string,
  ) {
    this.tagName = tag.toUpperCase();
  }

  get isConnected(): boolean {
    const top = this.getRootNode();
    return top === this.doc.body || top.tagName === '#SHADOW';
  }

  get textContent(): string {
    return this.children.map((c) => c.textContent).join('');
  }

  set textContent(value: string) {
    this.replaceChildren(value);
  }

  appendChild<T extends FakeChild>(child: T): T {
    if (child.parent) child.parent.removeChild(child);
    child.parent = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeChild): void {
    this.children = this.children.filter((c) => c !== child);
    child.parent = null;
  }

  remove(): void {
    this.parent?.removeChild(this);
  }

  /** Takes this element's place in its parent (nothing happens when it has none). */
  replaceWith(next: FakeChild): void {
    const parent = this.parent;
    if (!parent) return;
    if (next.parent) next.parent.removeChild(next);
    parent.children = parent.children.map((c) => (c === this ? next : c));
    next.parent = parent;
    this.parent = null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  replaceChildren(...nodes: (FakeChild | string)[]): void {
    for (const c of this.children) c.parent = null;
    this.children = [];
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new FakeText(n) : n);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === 'value') this.value = value;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  dispatch(type: string, extra: Partial<FakeEvent> = {}): FakeEvent {
    const event: FakeEvent = {
      type,
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() {
        event.defaultPrevented = true;
      },
      stopPropagation() {
        // Events do not bubble in this double.
      },
      ...extra,
    };
    for (const l of this.listeners.get(type) ?? []) l(event);
    return event;
  }

  /** A click: disabled buttons ignore it; a submit button submits its form. */
  click(): void {
    if (this.disabled) return;
    this.doc.clicks.push(this);
    this.dispatch('click');
    if (this.tagName === 'BUTTON' && this.getAttribute('type') === 'submit') {
      this.closest('form')?.dispatch('submit');
    }
  }

  focus(): void {
    this.doc.activeElement = this;
  }

  attachShadow(): FakeElement {
    this.shadow = new FakeElement(this.doc, '#shadow');
    return this.shadow;
  }

  getRootNode(): FakeElement {
    return this.parent ? this.parent.getRootNode() : this;
  }

  matches(selector: string): boolean {
    return parseSelector(selector).some(
      (s) =>
        (s.tag === null || s.tag.toUpperCase() === this.tagName) &&
        s.classes.every((c) => this.className.split(/\s+/).includes(c)) &&
        s.attrs.every((a) =>
          a.value === null ? this.attributes.has(a.name) : this.getAttribute(a.name) === a.value,
        ),
    );
  }

  closest(selector: string): FakeElement | null {
    if (this.matches(selector)) return this;
    return this.parent ? this.parent.closest(selector) : null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (el: FakeElement) => {
      for (const c of el.children) {
        if (!(c instanceof FakeElement)) continue;
        if (c.matches(selector)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  /** Whether the element and every ancestor are visible (no `hidden`). */
  get visible(): boolean {
    return !this.hidden && (this.parent ? this.parent.visible : true);
  }
}

export class FakeDocument {
  activeElement: FakeElement | null = null;
  readonly body: FakeElement;
  /** Every element clicked, in order (a download is a click on a temporary link). */
  readonly clicks: FakeElement[] = [];

  constructor() {
    this.body = new FakeElement(this, 'body');
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(this, tag);
  }

  createElementNS(_ns: string, tag: string): FakeElement {
    return new FakeElement(this, tag);
  }

  createTextNode(text: string): FakeText {
    return new FakeText(text);
  }
}

class FakeSheet {
  replaceSync(): void {
    // Styles are not modelled.
  }
}

/** Globals the widget touches outside the document (constructable sheets, instanceof checks). */
export function installDomGlobals(): void {
  Object.assign(globalThis, { CSSStyleSheet: FakeSheet, HTMLElement: FakeElement });
}

export const fakeWindow = {
  matchMedia: () => ({ matches: false }),
};
