import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../src/dom.js';
import { parseInline, parseMarkdown, safeHref } from '../src/markdown.js';
import { fakeDoc, fakeNode, inventory, type FakeNode } from './fake-dom.js';

const ALLOWED_TAGS = new Set([
  'p',
  'br',
  'strong',
  'em',
  'code',
  'pre',
  'ul',
  'ol',
  'li',
  'h3',
  'h4',
  'a',
]);
const ALLOWED_ATTRS = new Set(['href', 'rel', 'target']);

function render(src: string) {
  const root = fakeNode('el', 'div');
  renderMarkdown(fakeDoc, root as unknown as Node, src);
  return { root, ...inventory(root) };
}

function links(root: FakeNode): Record<string, string>[] {
  const out: Record<string, string>[] = [];
  const walk = (n: FakeNode) => {
    if (n.tag === 'a') out.push(n.attrs);
    n.children.forEach(walk);
  };
  walk(root);
  return out;
}

const XSS = [
  '<script>alert(1)</script>',
  '<img src=x onerror=alert(1)>',
  '<a href="javascript:alert(1)">x</a>',
  '[click](javascript:alert(1))',
  '[click](JaVaScRiPt:alert(1))',
  '[click](java\tscript:alert(1))',
  '[click](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)',
  '[click](vbscript:msgbox(1))',
  '[click](//evil.example/x)',
  '[click](/relative)',
  '&lt;script&gt;alert(1)&lt;/script&gt;',
  '<svg onload=alert(1)><iframe src="https://evil.example"></iframe>',
  '**<b onmouseover=alert(1)>bold</b>**',
  '```\n<script>alert(1)</script>\n```',
  '# <style>body{display:none}</style>',
  '[x](https://ok.example/"onmouseover="alert(1))',
];

describe('safe markdown renderer', () => {
  it.each(XSS)('creates only allowlisted elements and attributes for %s', (payload) => {
    const { tags, attrs, root } = render(payload);
    for (const t of tags) expect(ALLOWED_TAGS.has(t), `tag ${t}`).toBe(true);
    for (const a of attrs) expect(ALLOWED_ATTRS.has(a), `attribute ${a}`).toBe(true);
    for (const l of links(root)) {
      expect(l['href']).toMatch(/^(https?|mailto):/);
      expect(l['rel']).toBe('noopener noreferrer nofollow');
      expect(l['target']).toBe('_blank');
    }
  });

  it('keeps HTML as visible text, never markup', () => {
    const { text, tags } = render('<script>alert(1)</script> &amp; <b>x</b>');
    expect(text).toBe('<script>alert(1)</script> &amp; <b>x</b>');
    expect([...tags]).toEqual(['p']);
  });

  it('refuses unsafe link targets but keeps their text', () => {
    const { root, text } = render('[click](javascript:alert(1))');
    expect(links(root)).toEqual([]);
    expect(text).toBe('[click](javascript:alert(1))');
  });

  it('renders safe links with rel and target', () => {
    const { root } = render('See [the guide](https://help.example/refunds#window).');
    expect(links(root)).toEqual([
      {
        href: 'https://help.example/refunds#window',
        rel: 'noopener noreferrer nofollow',
        target: '_blank',
      },
    ]);
  });

  it('supports the documented subset', () => {
    const tree = parseMarkdown(
      '# Title\n#### Small\n\nHello **bold** and *it* and `code`\nnext line\n\n- one\n- two\n\n1. first\n2. second\n\n```\nraw *text*\n```',
    );
    const tags = tree.map((n) => (n.t === 'el' ? n.tag : 'text'));
    expect(tags).toEqual(['h3', 'h4', 'p', 'ul', 'ol', 'pre']);
    const { tags: all } = render('Hello **bold** *it* `c`\nline');
    expect([...all].sort()).toEqual(['br', 'code', 'em', 'p', 'strong']);
  });

  it('treats escapes and unclosed markers as text', () => {
    expect(parseInline('\\*not em\\* and *open')).toEqual([{ t: 'text', v: '*not em* and *open' }]);
  });

  it('bounds nesting and huge input', () => {
    const deep = '**'.repeat(50) + 'x' + '**'.repeat(50);
    expect(() => parseMarkdown(deep)).not.toThrow();
    const big = 'a *b* '.repeat(5_000);
    const tree = parseMarkdown(big);
    expect(tree.every((n) => n.t === 'el' && n.tag === 'p')).toBe(true);
  });

  it('safeHref accepts only absolute http, https and mailto', () => {
    expect(safeHref('https://a.example/x')).toBe('https://a.example/x');
    expect(safeHref('mailto:help@a.example')).toBe('mailto:help@a.example');
    for (const bad of [
      'javascript:alert(1)',
      ' javascript:x',
      'data:x',
      '/x',
      'ftp://a',
      'http://a\u0000b',
    ]) {
      expect(safeHref(bad)).toBeNull();
    }
  });
});
