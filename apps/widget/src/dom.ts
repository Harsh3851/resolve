import type { MdNode } from './markdown.js';
import { parseMarkdown } from './markdown.js';

/*
 * The only DOM construction helpers in the widget: elements, attributes and text nodes, never
 * HTML strings (no innerHTML, insertAdjacentHTML or document.write), so it works under a host
 * page's Trusted Types policy and untrusted text can never become markup.
 */

export type DocLike = Pick<Document, 'createElement' | 'createTextNode'>;

type Child = Node | string | null | false | undefined;

export interface Props {
  className?: string;
  attrs?: Readonly<Record<string, string>>;
  on?: Readonly<Record<string, (event: Event) => void>>;
}

/** createElement + attributes + listeners + children (strings become text nodes). */
export function h<K extends keyof HTMLElementTagNameMap>(
  doc: DocLike,
  tag: K,
  props: Props = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (props.className) node.className = props.className;
  for (const [name, value] of Object.entries(props.attrs ?? {})) {
    // Event-handler and style attributes are never set from strings (CSP, injection).
    if (/^on/i.test(name) || name.toLowerCase() === 'style') {
      throw new Error(`attribute ${name} is not allowed`);
    }
    node.setAttribute(name, value);
  }
  for (const [type, listener] of Object.entries(props.on ?? {})) {
    node.addEventListener(type, listener);
  }
  for (const child of children) {
    if (child === null || child === false || child === undefined) continue;
    node.appendChild(typeof child === 'string' ? doc.createTextNode(child) : child);
  }
  return node;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** A 24 x 24 icon from one SVG path, hidden from assistive technology (its button is labelled). */
export function icon(doc: Pick<Document, 'createElementNS'>, path: string): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const p = doc.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', path);
  svg.appendChild(p);
  return svg;
}

let idSeq = 0;
/** A unique element id inside the widget (labels, aria-labelledby). */
export const uid = (name: string): string => `rs-${name}-${String(++idSeq)}`;

/** Appends the parsed tree under `parent`; only allowlisted tags and attributes exist in it. */
export function appendTree(doc: DocLike, parent: Node, nodes: readonly MdNode[]): void {
  for (const n of nodes) {
    if (n.t === 'text') {
      parent.appendChild(doc.createTextNode(n.v));
      continue;
    }
    const node = doc.createElement(n.tag);
    for (const [name, value] of Object.entries(n.attrs ?? {})) node.setAttribute(name, value);
    appendTree(doc, node, n.c);
    parent.appendChild(node);
  }
}

/** Renders agent/KB markdown (safe subset) into `parent`. */
export function renderMarkdown(doc: DocLike, parent: Node, source: string): void {
  appendTree(doc, parent, parseMarkdown(source));
}

/** Plain text with line breaks preserved (visitor messages). */
export function renderText(doc: DocLike, parent: Node, source: string): void {
  source.split('\n').forEach((line, i) => {
    if (i > 0) parent.appendChild(doc.createElement('br'));
    parent.appendChild(doc.createTextNode(line));
  });
}

/** Relative luminance (WCAG 2.x) of a #rrggbb colour. */
export function luminance(hex: string): number {
  const v = /^#?([0-9a-f]{6})$/i.exec(hex)?.[1] ?? '000000';
  const [r, g, b] = [0, 2, 4].map((o) => {
    const c = parseInt(v.slice(o, o + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Text colour (white or near-black) with the higher contrast on `accent`. */
export function textOn(accent: string): string {
  return contrastRatio(accent, '#ffffff') >= contrastRatio(accent, '#111111')
    ? '#ffffff'
    : '#111111';
}
