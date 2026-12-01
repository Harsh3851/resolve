/*
 * HTML render of the demo's own help-centre articles. The fixtures use a fixed, tiny markdown
 * subset (`## ` headings, paragraphs, `- ` and `1. ` lists; types.ts), so a full parser and the
 * sandboxed sanitiser child process (ADR-0011) are not needed at seed time: every text node is
 * escaped and only these tags are produced. Anything outside the subset is rejected, so a
 * fixture edit cannot silently ship markup.
 */

const escapeHtml = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const UNSUPPORTED = /[<`*_[\]|]|^\s*>|^#(?!# )|^\s*#{3,}/m;

export function renderFixtureMarkdown(body: string): string {
  if (UNSUPPORTED.test(body)) throw new Error('demo article uses markdown outside the subset');
  const out: string[] = [];
  for (const block of body.trim().split(/\n\s*\n/)) {
    const lines = block.split('\n').map((l) => l.trim());
    const first = lines[0] ?? '';
    if (first.startsWith('## ')) {
      out.push(`<h2>${escapeHtml(first.slice(3).trim())}</h2>`);
      const rest = lines.slice(1).join(' ').trim();
      if (rest) out.push(`<p>${escapeHtml(rest)}</p>`);
    } else if (lines.every((l) => l.startsWith('- '))) {
      out.push(`<ul>${lines.map((l) => `<li>${escapeHtml(l.slice(2))}</li>`).join('')}</ul>`);
    } else if (lines.every((l) => /^\d+\. /.test(l))) {
      const items = lines.map((l) => `<li>${escapeHtml(l.replace(/^\d+\. /, ''))}</li>`);
      out.push(`<ol>${items.join('')}</ol>`);
    } else {
      out.push(`<p>${escapeHtml(lines.join(' '))}</p>`);
    }
  }
  return out.join('\n');
}
