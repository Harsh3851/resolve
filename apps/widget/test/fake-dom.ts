/** A tiny DOM double that records exactly which elements and attributes were created. */
export interface FakeNode {
  kind: 'el' | 'text';
  tag?: string;
  text?: string;
  attrs: Record<string, string>;
  children: FakeNode[];
  listeners: string[];
  className: string;
  appendChild(child: FakeNode): FakeNode;
  setAttribute(name: string, value: string): void;
  addEventListener(type: string): void;
}

export function fakeNode(kind: 'el' | 'text', tag?: string, text?: string): FakeNode {
  const node: FakeNode = {
    kind,
    ...(tag !== undefined ? { tag } : {}),
    ...(text !== undefined ? { text } : {}),
    attrs: {},
    children: [],
    listeners: [],
    className: '',
    appendChild(child) {
      node.children.push(child);
      return child;
    },
    setAttribute(name, value) {
      node.attrs[name] = value;
    },
    addEventListener(type) {
      node.listeners.push(type);
    },
  };
  return node;
}

export const fakeDoc = {
  createElement: (tag: string) => fakeNode('el', tag),
  createTextNode: (text: string) => fakeNode('text', undefined, text),
} as unknown as Pick<Document, 'createElement' | 'createTextNode'>;

/** Every element tag and attribute name in the tree. */
export function inventory(root: FakeNode): { tags: Set<string>; attrs: Set<string>; text: string } {
  const tags = new Set<string>();
  const attrs = new Set<string>();
  let text = '';
  const walk = (n: FakeNode) => {
    if (n.kind === 'text') {
      text += n.text ?? '';
      return;
    }
    if (n.tag) tags.add(n.tag);
    for (const a of Object.keys(n.attrs)) attrs.add(a);
    n.children.forEach(walk);
  };
  root.children.forEach(walk);
  return { tags, attrs, text };
}
