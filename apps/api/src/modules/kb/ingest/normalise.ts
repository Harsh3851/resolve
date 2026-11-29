import { Parser } from 'htmlparser2';

/**
 * Text normalisation and sanitisation for KB content. Everything the KB stores and indexes is
 * plain markdown text: raw HTML never survives (articles drop it, HTML uploads are converted
 * to text with headings), so stored content cannot carry scripts or event handlers, and link
 * URLs with unsafe schemes are neutralised. The web app still renders markdown with its own
 * sanitiser (defence in depth).
 */

// Zero-width characters, bidi overrides/isolates and the BOM confuse search and can hide text.
const INVISIBLE = /[\u200B-\u200D\u2060\uFEFF\u202A-\u202E\u2066-\u2069]/g;
// C0/C1 control characters except tab and newline.
// eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

/** NFC, LF line endings, no invisible/control characters, trimmed lines, at most one blank line. */
export function normaliseText(input: string): string {
  return input
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(INVISIBLE, '')
    .replace(CONTROL, '')
    .replace(/\t/g, '    ')
    .split('\n')
    .map((line) => line.replace(/\s+$/u, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const SAFE_SCHEMES = new Set(['http', 'https', 'mailto', 'tel']);

/** True for relative URLs and http(s)/mailto/tel; false for javascript:, data:, vbscript:, ... */
export function isSafeUrl(raw: string): boolean {
  // Browsers ignore whitespace/control characters inside the scheme ("java\tscript:") and
  // decode entities; do the same before checking.
  const decoded = raw
    .replace(/&#x([0-9a-f]+);?/gi, (_m, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);?/g, (_m, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&colon;/gi, ':')
    // eslint-disable-next-line no-control-regex -- see above
    .replace(/[\s\u0000-\u001F]+/g, '');
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(decoded);
  if (!scheme?.[1]) return true;
  return SAFE_SCHEMES.has(scheme[1].toLowerCase());
}

const DROP_WITH_CONTENT = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'iframe',
  'object',
  'embed',
  'svg',
  'math',
  'head',
  'textarea',
  'select',
  'button',
  'canvas',
  'video',
  'audio',
]);
const BLOCK = new Set([
  'p',
  'div',
  'section',
  'article',
  'main',
  'header',
  'footer',
  'aside',
  'nav',
  'blockquote',
  'figure',
  'figcaption',
  'ul',
  'ol',
  'dl',
  'dt',
  'dd',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'form',
  'fieldset',
  'details',
  'summary',
  'address',
  'hr',
]);

/** Strips HTML tags from a fragment, dropping dangerous elements with their content. */
function stripHtml(fragment: string): string {
  return htmlToMarkdown(fragment, { inline: true }).text;
}

/**
 * Converts HTML to markdown-flavoured plain text: headings become `#` lines (so chunking stays
 * heading-aware), lists `- `, preformatted blocks fenced code, table rows ` | `-joined cells.
 * Scripts, styles, frames and other active content are dropped with their content; attributes
 * (event handlers, URLs) are never copied. The first `<title>`/`<h1>` is returned as a title.
 */
export function htmlToMarkdown(
  html: string,
  opts: { inline?: boolean } = {},
): { text: string; title: string | null } {
  const out: string[] = [];
  let skipDepth = 0;
  let preDepth = 0;
  let headingLevel = 0;
  let heading = '';
  let title: string | null = null;
  let inTitle = false;
  let titleText = '';
  const listStack: { ordered: boolean; n: number }[] = [];
  let cellIndex = 0;

  const newline = (count = 1) => {
    if (opts.inline) {
      out.push(' ');
      return;
    }
    out.push('\n'.repeat(count));
  };

  const parser = new Parser(
    {
      onopentag(name) {
        if (name === 'title') {
          inTitle = true;
          return;
        }
        if (DROP_WITH_CONTENT.has(name)) {
          skipDepth++;
          return;
        }
        if (skipDepth > 0) return;
        if (/^h[1-6]$/.test(name)) {
          headingLevel = Number(name[1]);
          heading = '';
          newline(2);
          return;
        }
        if (headingLevel) return;
        switch (name) {
          case 'br':
            newline();
            break;
          case 'pre':
            preDepth++;
            if (!opts.inline) out.push('\n\n```\n');
            break;
          case 'code':
            if (preDepth === 0) out.push('`');
            break;
          case 'li': {
            const list = listStack.at(-1);
            newline();
            if (list) {
              list.n++;
              out.push(
                `${'  '.repeat(Math.max(0, listStack.length - 1))}${list.ordered ? `${String(list.n)}.` : '-'} `,
              );
            } else {
              out.push('- ');
            }
            break;
          }
          case 'ul':
          case 'ol':
            listStack.push({ ordered: name === 'ol', n: 0 });
            newline(listStack.length === 1 ? 2 : 1);
            break;
          case 'tr':
            cellIndex = 0;
            newline();
            break;
          case 'td':
          case 'th':
            if (cellIndex++ > 0) out.push(' | ');
            break;
          default:
            if (BLOCK.has(name)) newline(2);
        }
      },
      ontext(text) {
        if (inTitle) {
          titleText += text;
          return;
        }
        if (skipDepth > 0) return;
        if (headingLevel) {
          heading += text;
          return;
        }
        out.push(preDepth > 0 ? text : text.replace(/\s+/g, ' '));
      },
      onclosetag(name) {
        if (name === 'title') {
          inTitle = false;
          const t = titleText.replace(/\s+/g, ' ').trim();
          if (t && title === null) title = t;
          return;
        }
        if (DROP_WITH_CONTENT.has(name)) {
          skipDepth = Math.max(0, skipDepth - 1);
          return;
        }
        if (skipDepth > 0) return;
        if (/^h[1-6]$/.test(name) && headingLevel) {
          const text = heading.replace(/\s+/g, ' ').trim();
          if (text) {
            if (opts.inline) out.push(` ${text} `);
            else out.push(`${'#'.repeat(headingLevel)} ${text}`);
            if (headingLevel === 1 && title === null) title = text;
          }
          headingLevel = 0;
          newline(2);
          return;
        }
        if (headingLevel) return;
        switch (name) {
          case 'pre':
            preDepth = Math.max(0, preDepth - 1);
            if (!opts.inline) out.push('\n```\n\n');
            break;
          case 'code':
            if (preDepth === 0) out.push('`');
            break;
          case 'ul':
          case 'ol':
            listStack.pop();
            newline(2);
            break;
          default:
            if (BLOCK.has(name)) newline(2);
        }
      },
    },
    { decodeEntities: true, lowerCaseTags: true, recognizeSelfClosing: true },
  );
  parser.write(html);
  parser.end();
  const text = out.join('');
  return {
    text: opts.inline ? text.replace(/\s+/g, ' ').trim() : normaliseText(text),
    title,
  };
}

const FENCE = /^ {0,3}(```|~~~)/;

/**
 * Sanitises author-written markdown: raw HTML is removed (dangerous elements with their
 * content, other tags keep their text), HTML comments are dropped and link/image/autolink/
 * reference URLs with unsafe schemes become `#`. Fenced and inline code are left untouched
 * (they render as text).
 */
export function sanitiseMarkdown(input: string): string {
  const lines = normaliseText(input).split('\n');
  const out: string[] = [];
  let fence: string | null = null;
  let buffer: string[] = [];

  const flush = () => {
    if (buffer.length === 0) return;
    out.push(sanitiseProse(buffer.join('\n')));
    buffer = [];
  };

  for (const line of lines) {
    const m = FENCE.exec(line);
    if (fence) {
      out.push(line);
      if (m?.[1] === fence) fence = null;
      continue;
    }
    if (m?.[1]) {
      flush();
      fence = m[1];
      out.push(line);
      continue;
    }
    buffer.push(line);
  }
  flush();
  return normaliseText(out.join('\n'));
}

function sanitiseProse(text: string): string {
  // Protect inline code spans.
  const spans: string[] = [];
  let s = text.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (m) => {
    spans.push(m);
    return `\u0000${String(spans.length - 1)}\u0000`;
  });
  s = s.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  // Raw HTML (blocks or inline tags): convert to text, dropping active content entirely.
  s = s.replace(
    /<(script|style|iframe|object|embed|noscript|template|svg|math|textarea)\b[\s\S]*?(?:<\/\1\s*>|$)/gi,
    '',
  );
  // Autolinks first (<scheme:...> is not a tag): unsafe schemes become `#`.
  s = s.replace(/<([a-z][a-z0-9+.-]*:[^>\s]*)>/gi, (m, url: string) => (isSafeUrl(url) ? m : '#'));
  s = s.replace(/<\/?[a-z][a-z0-9-]*(?:\s[^>]*)?\/?>/gi, (tag) => stripHtml(tag));
  // Inline links and images: [text](url "title") / ![alt](url); URLs may hold balanced ().
  s = s.replace(
    /(!?\[[^\]]*\]\()\s*(<[^>]*>|(?:[^()\s]|\([^()\s]*\))*)([^)]*\))/g,
    (_m, pre: string, url: string, post: string) =>
      isSafeUrl(url.replace(/^<|>$/g, '')) ? `${pre}${url}${post}` : `${pre}#${post}`,
  );
  // Reference definitions: [id]: url
  s = s.replace(/^( {0,3}\[[^\]]+\]:\s*)(\S+)/gm, (m, pre: string, url: string) =>
    isSafeUrl(url.replace(/^<|>$/g, '')) ? m : `${pre}#`,
  );
  // eslint-disable-next-line no-control-regex -- placeholder delimiter inserted above
  return s.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => spans[Number(i)] ?? '');
}
