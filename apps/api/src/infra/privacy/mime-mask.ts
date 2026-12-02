import { maskDigitsInPlace, maskHtml } from './card-mask.js';

/**
 * Card data in a raw MIME message kept for re-import (the IMAP poison quarantine, 30 days):
 * headers and every leaf part are masked in place with `maskDigitsInPlace` (card digits except
 * the last four, security-code digits, become `*`). Multipart bodies are walked by boundary;
 * base64 parts are decoded, masked on their bytes and re-encoded (76-character lines), so the
 * message still parses on re-import. 7bit, 8bit and quoted-printable parts are masked as they
 * are. Not covered (documented in ARCHITECTURE "Payment card data"): RFC 2047 encoded-word
 * headers, a number split by a quoted-printable soft line break, and non-ASCII-compatible
 * charsets (UTF-16). Bounded: 20 nesting levels, then the rest is masked as plain text.
 */

export interface RawMaskResult {
  raw: Buffer;
  cards: number;
  cvv: number;
}

const MAX_DEPTH = 20;

function splitHead(part: string): { head: string; sep: string; body: string } {
  const m = /\r?\n\r?\n/.exec(part);
  if (!m) return { head: part, sep: '', body: '' };
  return { head: part.slice(0, m.index), sep: m[0], body: part.slice(m.index + m[0].length) };
}

/** A header's value, folded lines joined (first occurrence). */
function headerValue(head: string, name: string): string | null {
  const unfolded = head.replace(/\r?\n[ \t]+/g, ' ');
  return new RegExp(`^${name}:[ \\t]*(.*)$`, 'im').exec(unfolded)?.[1] ?? null;
}

function wrapBase64(b64: string, eol: string): string {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines.join(eol);
}

function maskPart(part: string, depth: number, totals: { cards: number; cvv: number }): string {
  const { head, sep, body } = splitHead(part);
  const h = maskDigitsInPlace(head);
  totals.cards += h.cards;
  totals.cvv += h.cvv;
  if (!sep) return h.text;
  const type = headerValue(head, 'content-type') ?? '';
  const boundary = /boundary="?([^";\r\n]{1,200})"?/i.exec(type)?.[1];
  if (/^\s*multipart\//i.test(type) && boundary && depth < MAX_DEPTH) {
    const delimiter = `--${boundary}`;
    const pieces = body.split(delimiter);
    // pieces[0] is the preamble; each next piece starts with the rest of its delimiter line.
    const out = pieces.map((piece, i) => {
      // The preamble, and the closing delimiter with its epilogue, are plain text.
      if (i === 0 || piece.startsWith('--')) return maskDigitsInPlace(piece).text;
      const eol = /^[ \t]*\r?\n/.exec(piece);
      if (!eol) return maskDigitsInPlace(piece).text;
      return eol[0] + maskPart(piece.slice(eol[0].length), depth + 1, totals);
    });
    return `${h.text}${sep}${out.join(delimiter)}`;
  }
  const encoding = (headerValue(head, 'content-transfer-encoding') ?? '').trim().toLowerCase();
  if (encoding === 'base64') {
    const trailing = /\s*$/.exec(body)?.[0] ?? '';
    const bytes = Buffer.from(body, 'base64').toString('latin1');
    const b = /^\s*text\/html/i.test(type) ? maskHtml(bytes, '*') : maskDigitsInPlace(bytes);
    if (b.cards + b.cvv === 0) return `${h.text}${sep}${body}`;
    totals.cards += b.cards;
    totals.cvv += b.cvv;
    const eol = sep.startsWith('\r') ? '\r\n' : '\n';
    const encoded = wrapBase64(Buffer.from(b.text, 'latin1').toString('base64'), eol);
    return `${h.text}${sep}${encoded}${trailing}`;
  }
  // HTML parts are searched on their visible text (entities, span splits), digits become `*`.
  const b = /^\s*text\/html/i.test(type) ? maskHtml(body, '*') : maskDigitsInPlace(body);
  totals.cards += b.cards;
  totals.cvv += b.cvv;
  return `${h.text}${sep}${b.text}`;
}

/** Masks card numbers and security codes in a raw RFC 5322 message. */
export function maskRawMessage(raw: Buffer): RawMaskResult {
  const totals = { cards: 0, cvv: 0 };
  const text = raw.toString('latin1');
  const masked = maskPart(text, 0, totals);
  if (totals.cards + totals.cvv === 0) return { raw, cards: 0, cvv: 0 };
  return { raw: Buffer.from(masked, 'latin1'), ...totals };
}
