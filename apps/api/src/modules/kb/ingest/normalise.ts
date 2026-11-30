import { Parser } from 'htmlparser2';

/**
 * Text normalisation for KB content (linear-time only: no backtracking patterns). HTML uploads
 * are converted to markdown-flavoured text here; all markdown is then sanitised on a CommonMark
 * AST by `safe-markdown.ts` (raw HTML dropped, URL schemes allowlisted).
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
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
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
