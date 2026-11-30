/*
 * Safe markdown subset for agent replies and knowledge base articles. The parser produces a
 * plain data tree whose element tags and attributes come from fixed allowlists; dom.ts turns
 * it into DOM nodes with createElement/createTextNode only. Input is never interpreted as HTML:
 * `<script>` in a reply is just text.
 */

export type AllowedTag =
  'p' | 'br' | 'strong' | 'em' | 'code' | 'pre' | 'ul' | 'ol' | 'li' | 'h3' | 'h4' | 'a';
export type AllowedAttr = 'href' | 'rel' | 'target';

export type MdNode =
  | { t: 'text'; v: string }
  | { t: 'el'; tag: AllowedTag; attrs?: Partial<Record<AllowedAttr, string>>; c: MdNode[] };

/** Longer input is shown as plain paragraphs (the parser stays cheap on pathological text). */
export const MAX_MARKDOWN_CHARS = 20_000;
const MAX_INLINE_DEPTH = 4;
const SAFE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

const text = (v: string): MdNode => ({ t: 'text', v });
const el = (tag: AllowedTag, c: MdNode[], attrs?: Partial<Record<AllowedAttr, string>>): MdNode =>
  attrs ? { t: 'el', tag, attrs, c } : { t: 'el', tag, c };

/** Absolute http(s)/mailto URL, normalised; anything else (javascript:, data:, relative) is null. */
export function safeHref(raw: string): string | null {
  const value = raw.trim();
  // Control characters and whitespace inside a scheme are a classic filter bypass.
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  if (!value || /[\u0000-\u0020\u007f-\u009f]/u.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return SAFE_PROTOCOLS.has(url.protocol) ? url.href : null;
}

const INLINE_PATTERNS: readonly { re: RegExp; kind: 'code' | 'strong' | 'em' | 'link' }[] = [
  { re: /`([^`\n]+)`/y, kind: 'code' },
  { re: /\*\*([^*\n](?:[^\n]*?[^*\n])?)\*\*/y, kind: 'strong' },
  { re: /__([^_\n](?:[^\n]*?[^_\n])?)__/y, kind: 'strong' },
  { re: /\*([^*\s](?:[^*\n]*?[^*\s])?)\*/y, kind: 'em' },
  { re: /_([^_\s](?:[^_\n]*?[^_\s])?)_/y, kind: 'em' },
  { re: /\[([^\]\n]{1,500})\]\(([^()\s]{1,2000})\)/y, kind: 'link' },
];
const SPECIAL = /[`*_[\\]/;

/** Inline markup of one line (no newlines). */
export function parseInline(src: string, depth = 0): MdNode[] {
  if (depth >= MAX_INLINE_DEPTH) return src ? [text(src)] : [];
  const out: MdNode[] = [];
  let buf = '';
  let i = 0;
  const flush = () => {
    if (buf) out.push(text(buf));
    buf = '';
  };
  while (i < src.length) {
    const ch = src.charAt(i);
    if (!SPECIAL.test(ch)) {
      buf += ch;
      i++;
      continue;
    }
    if (ch === '\\' && i + 1 < src.length && /[`*_[\]()\\#>-]/.test(src.charAt(i + 1))) {
      buf += src.charAt(i + 1);
      i += 2;
      continue;
    }
    let matched = false;
    for (const { re, kind } of INLINE_PATTERNS) {
      re.lastIndex = i;
      const m = re.exec(src);
      if (!m) continue;
      const inner = m[1] ?? '';
      flush();
      if (kind === 'code') {
        out.push(el('code', [text(inner)]));
      } else if (kind === 'link') {
        const href = safeHref(m[2] ?? '');
        const label = parseInline(inner, depth + 1);
        // An unsafe target keeps the visible text but never becomes a link.
        out.push(
          href
            ? el('a', label, { href, rel: 'noopener noreferrer nofollow', target: '_blank' })
            : text(m[0]),
        );
      } else {
        out.push(el(kind, parseInline(inner, depth + 1)));
      }
      i += m[0].length;
      matched = true;
      break;
    }
    if (!matched) {
      buf += ch;
      i++;
    }
  }
  flush();
  return out;
}

function paragraph(lines: readonly string[]): MdNode {
  const c: MdNode[] = [];
  lines.forEach((line, n) => {
    if (n > 0) c.push(el('br', []));
    c.push(...parseInline(line));
  });
  return el('p', c);
}

const BULLET = /^\s{0,3}[-*+]\s+(.*)$/;
const ORDERED = /^\s{0,3}\d{1,9}[.)]\s+(.*)$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s{0,3}```/;

/** Parses the safe subset into a tree of allowlisted elements and text. */
export function parseMarkdown(src: string): MdNode[] {
  const normalised = src.replace(/\r\n?/g, '\n');
  if (normalised.length > MAX_MARKDOWN_CHARS) {
    return normalised
      .split(/\n{2,}/)
      .filter((block) => block.trim() !== '')
      .map((block) => el('p', [text(block)]));
  }
  const lines = normalised.split('\n');
  const blocks: MdNode[] = [];
  let para: string[] = [];
  const endPara = () => {
    if (para.length > 0) blocks.push(paragraph(para));
    para = [];
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (FENCE.test(line)) {
      endPara();
      const code: string[] = [];
      i++;
      while (i < lines.length && !FENCE.test(lines[i] ?? '')) code.push(lines[i++] ?? '');
      i++; // closing fence (or end of input)
      blocks.push(el('pre', [el('code', [text(code.join('\n'))])]));
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      endPara();
      const level = (heading[1] ?? '#').length;
      blocks.push(el(level >= 4 ? 'h4' : 'h3', parseInline(heading[2] ?? '')));
      i++;
      continue;
    }
    const listRe = BULLET.test(line) ? BULLET : ORDERED.test(line) ? ORDERED : null;
    if (listRe) {
      endPara();
      const items: MdNode[] = [];
      while (i < lines.length) {
        const m = listRe.exec(lines[i] ?? '');
        if (!m) break;
        items.push(el('li', parseInline(m[1] ?? '')));
        i++;
      }
      blocks.push(el(listRe === BULLET ? 'ul' : 'ol', items));
      continue;
    }
    if (line.trim() === '') endPara();
    else para.push(line.trim());
    i++;
  }
  endPara();
  return blocks;
}
