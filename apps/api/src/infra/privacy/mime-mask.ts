import { applyMaskEdits, cardMaskEdits } from './card-mask.js';

/**
 * Card data in a raw MIME message kept for re-import (the IMAP poison quarantine, 30 days).
 * Every header block and every part is masked: card digits except the last four, and
 * security-code digits, become `*`.
 *
 * - Text parts (`text/*`, and parts without a type) are decoded from their transfer encoding
 *   (base64, quoted-printable, 7bit/8bit) AND their charset, so no-break or thin spaces and
 *   full-width digits in UTF-8 are seen as such (re-review 2). Masked digits are replaced in
 *   the original bytes (single-byte charsets and UTF-8 keep every other byte); other charsets
 *   (Shift_JIS, UTF-16...) are re-encoded as UTF-8 and the part's charset says so. The part is
 *   then re-encoded with its transfer encoding (base64 in 76-character lines, quoted-printable
 *   with soft breaks), so the message still parses on re-import.
 * - HTML parts are searched on their visible text (entities, tag splits; `a < b` is text).
 * - Attachments and other non-text parts are decoded from their transfer encoding and masked
 *   byte for byte (ASCII digits only): a card typed into a CSV or plain text attachment is
 *   masked, text inside compressed formats (PDF streams, DOCX) is not.
 * - Nested messages (`message/rfc822`) are walked like the outer one; multipart bodies are split
 *   on their boundary (quoted or not, trailing spaces ignored).
 * - Headers, including RFC 2047 encoded words (`=?UTF-8?Q?...?=`, adjacent words joined):
 *   a masked run of encoded words is written back as UTF-8 base64 encoded words.
 *
 * Bounded: 20 nesting levels, then the rest is masked as plain text; every pass is linear in the
 * message size (up to the poller's 15 MB cap).
 */

export interface RawMaskResult {
  raw: Buffer;
  cards: number;
  cvv: number;
}

interface Totals {
  cards: number;
  cvv: number;
}

const MAX_DEPTH = 20;
const UTF8_LABELS = new Set(['', 'utf-8', 'utf8', 'us-ascii', 'ascii', 'unicode-1-1-utf-8']);

/** Bytes (a latin1 string) decoded as UTF-8, with each code unit's byte offset. */
function decodeUtf8(bytes: string): { text: string; offsets: Int32Array } {
  const n = bytes.length;
  const units = new Uint16Array(n);
  const offsets = new Int32Array(n + 1);
  const cont = (k: number) => {
    const b = k < n ? bytes.charCodeAt(k) : -1;
    return b >= 0x80 && b <= 0xbf ? b & 0x3f : -1;
  };
  let u = 0;
  let i = 0;
  while (i < n) {
    const b0 = bytes.charCodeAt(i);
    // A byte that is not valid UTF-8 reads as Latin-1 (a stray 0xA0 is still a no-break space).
    let cp = b0;
    let size = 1;
    if (b0 < 0x80) {
      cp = b0;
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      const b1 = cont(i + 1);
      if (b1 >= 0) {
        cp = ((b0 & 0x1f) << 6) | b1;
        size = 2;
      }
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      const b1 = cont(i + 1);
      const b2 = cont(i + 2);
      const v = ((b0 & 0x0f) << 12) | (b1 << 6) | b2;
      if (b1 >= 0 && b2 >= 0 && v >= 0x800 && (v < 0xd800 || v > 0xdfff)) {
        cp = v;
        size = 3;
      }
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      const b1 = cont(i + 1);
      const b2 = cont(i + 2);
      const b3 = cont(i + 3);
      const v = ((b0 & 0x07) << 18) | (b1 << 12) | (b2 << 6) | b3;
      if (b1 >= 0 && b2 >= 0 && b3 >= 0 && v >= 0x10000 && v <= 0x10ffff) {
        cp = v;
        size = 4;
      }
    }
    offsets[u] = i;
    if (cp > 0xffff) {
      const v = cp - 0x10000;
      units[u++] = 0xd800 + (v >> 10);
      offsets[u] = i;
      units[u++] = 0xdc00 + (v & 0x3ff);
    } else {
      units[u++] = cp;
    }
    i += size;
  }
  offsets[u] = n;
  const parts: string[] = [];
  for (let k = 0; k < u; k += 8192) {
    parts.push(String.fromCharCode(...units.subarray(k, Math.min(u, k + 8192))));
  }
  return { text: parts.join(''), offsets };
}

/**
 * Masks the bytes (a latin1 string) of one text: decoded with `charset` (null: bytes as they
 * are, ASCII digits only), searched as text or HTML. Returns the masked bytes; `utf8` is set
 * when they had to be re-encoded as UTF-8 (a multi-byte charset other than UTF-8).
 */
function maskBytes(
  bytes: string,
  charset: string | null,
  html: boolean,
): { bytes: string; cards: number; cvv: number; utf8: boolean } {
  let text = bytes;
  // How code units map back to bytes: one to one, through offsets, or not at all (re-encode).
  let map: 'identity' | Int32Array | null = 'identity';
  if (charset === null) {
    if (!/[0-9]{3}|&#/.test(bytes)) return { bytes, cards: 0, cvv: 0, utf8: false };
  } else if (UTF8_LABELS.has(charset)) {
    // Pure ASCII (most mail) needs no decoding.
    if (/[^ -~\t\r\n]/.test(bytes)) ({ text, offsets: map } = decodeUtf8(bytes));
  } else {
    let decoder: InstanceType<typeof TextDecoder> | null = null;
    try {
      decoder = new TextDecoder(charset);
    } catch {
      decoder = null; // unknown label: read as UTF-8
    }
    if (decoder) {
      text = decoder.decode(Buffer.from(bytes, 'latin1'));
      // One code unit per byte: a single-byte charset, digits are in place.
      if (text.length !== bytes.length) map = null;
    } else if (/[^ -~\t\r\n]/.test(bytes)) {
      ({ text, offsets: map } = decodeUtf8(bytes));
    }
  }
  const r = cardMaskEdits(text, html);
  if (r.edits.length === 0) return { bytes, cards: 0, cvv: 0, utf8: false };
  if (map === 'identity') {
    return { bytes: applyMaskEdits(bytes, r.edits, '*'), cards: r.cards, cvv: r.cvv, utf8: false };
  }
  if (map) {
    const offsets = map;
    const mapped = r.edits.map((k) => offsets[k] ?? 0);
    return { bytes: applyMaskEdits(bytes, mapped, '*'), cards: r.cards, cvv: r.cvv, utf8: false };
  }
  const masked = Buffer.from(applyMaskEdits(text, r.edits, '*'), 'utf8').toString('latin1');
  return { bytes: masked, cards: r.cards, cvv: r.cvv, utf8: true };
}

function splitHead(part: string): { head: string; sep: string; body: string } {
  // A part without headers starts with its blank line.
  const lead = /^\r?\n/.exec(part);
  if (lead) return { head: '', sep: lead[0], body: part.slice(lead[0].length) };
  const m = /\r?\n\r?\n/.exec(part);
  if (!m) return { head: part, sep: '', body: '' };
  return { head: part.slice(0, m.index), sep: m[0], body: part.slice(m.index + m[0].length) };
}

/** A header's value, folded lines joined (first occurrence). */
function headerValue(head: string, name: string): string | null {
  const unfolded = head.replace(/\r?\n[ \t]+/g, ' ');
  return new RegExp(`^${name}:[ \\t]*(.*)$`, 'im').exec(unfolded)?.[1] ?? null;
}

/** A Content-Type parameter (quoted or not; surrounding spaces ignored). */
function param(value: string, name: string): string | null {
  const m = new RegExp(
    `(?:^|;)\\s*${name}\\s*=\\s*(?:"([^"]{1,200})"|([^;\\s"]{1,200}))`,
    'i',
  ).exec(value);
  return m ? (m[1] ?? m[2] ?? null) : null;
}

function trailingSpace(s: string): string {
  let k = s.length;
  while (k > 0 && /\s/.test(s[k - 1] ?? '')) k--;
  return s.slice(k);
}

function wrapBase64(b64: string, eol: string): string {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines.join(eol);
}

const hexValue = (c: number) =>
  c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1;

/** Quoted-printable to bytes (a latin1 string): `=XX` escapes and soft line breaks removed. */
function qpDecode(body: string): string {
  const out: string[] = [];
  let at = 0;
  let i = body.indexOf('=');
  while (i !== -1) {
    const hi = hexValue(body.charCodeAt(i + 1));
    const lo = hexValue(body.charCodeAt(i + 2));
    if (hi >= 0 && lo >= 0) {
      out.push(body.slice(at, i), String.fromCharCode(hi * 16 + lo));
      at = i + 3;
      i = body.indexOf('=', at);
      continue;
    }
    // A soft line break: "=" then optional spaces (a few, bounded) and the line end.
    let k = i + 1;
    while (k < body.length && k - i <= 200 && (body[k] === ' ' || body[k] === '\t')) k++;
    const end = body[k] === '\n' ? k + 1 : body[k] === '\r' && body[k + 1] === '\n' ? k + 2 : -1;
    if (end !== -1) {
      out.push(body.slice(at, i));
      at = end;
      i = body.indexOf('=', at);
      continue;
    }
    // A literal "=" stays in the pending slice.
    i = body.indexOf('=', i + 1);
  }
  out.push(body.slice(at));
  return out.join('');
}

/** Bytes (a latin1 string) to quoted-printable, lines of at most 76 characters (one pass). */
function qpEncode(bytes: string, eol: string): string {
  const n = bytes.length;
  // Worst case: every byte escaped (3) plus a soft break ("=" + eol) every 25 bytes.
  const out = new Uint8Array(n * 3 + Math.ceil(n / 25) * 3 + 16);
  const eolCodes = Array.from(eol, (c) => c.charCodeAt(0));
  const hex = '0123456789ABCDEF';
  let o = 0;
  let col = 0;
  const put = (c: number) => {
    out[o++] = c;
  };
  const softBreak = () => {
    put(61);
    for (const c of eolCodes) put(c);
    col = 0;
  };
  for (let k = 0; k < n; k++) {
    const c = bytes.charCodeAt(k);
    // Line ends (CRLF or LF) are kept as hard breaks.
    if (c === 13 && bytes.charCodeAt(k + 1) === 10) continue;
    if (c === 10) {
      for (const e of eolCodes) put(e);
      col = 0;
      continue;
    }
    const next = bytes.charCodeAt(k + 1);
    const lastOnLine = k + 1 >= n || next === 10 || (next === 13 && bytes.charCodeAt(k + 2) === 10);
    const literal = (c >= 33 && c <= 126 && c !== 61) || ((c === 32 || c === 9) && !lastOnLine);
    const width = literal ? 1 : 3;
    if (col + width > 75) softBreak();
    if (literal) {
      put(c);
    } else {
      put(61);
      put(hex.charCodeAt(c >> 4));
      put(hex.charCodeAt(c & 15));
    }
    col += width;
  }
  return Buffer.from(out.buffer, 0, o).toString('latin1');
}

const ENCODED_WORD = /=\?([^?\s]{1,64})\?([BbQq])\?([^?\s]{0,2000})\?=/g;

function decodeWord(charset: string, encoding: string, payload: string): string {
  const bytes =
    encoding.toUpperCase() === 'B'
      ? Buffer.from(payload, 'base64')
      : Buffer.from(qpDecode(payload.replace(/_/g, ' ')), 'latin1');
  const label = charset.split('*')[0]?.toLowerCase() ?? '';
  try {
    return new TextDecoder(UTF8_LABELS.has(label) ? 'utf-8' : label).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

/** UTF-8 base64 encoded words, at most 30 code points each (well under 75 characters). */
function encodeWords(text: string): string {
  const points = Array.from(text);
  const words: string[] = [];
  for (let k = 0; k < points.length; k += 30) {
    const chunk = points.slice(k, k + 30).join('');
    words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`);
  }
  return words.join(' ');
}

/** Encoded words in a header block (runs separated only by whitespace are one text). */
function maskEncodedWords(head: string, totals: Totals): string {
  if (!head.includes('=?')) return head;
  const runs: { start: number; end: number; text: string }[] = [];
  for (const m of head.matchAll(ENCODED_WORD)) {
    const text = decodeWord(m[1] ?? '', m[2] ?? '', m[3] ?? '');
    const prev = runs[runs.length - 1];
    if (prev && /^\s*$/.test(head.slice(prev.end, m.index))) {
      prev.text += text;
      prev.end = m.index + m[0].length;
    } else {
      runs.push({ start: m.index, end: m.index + m[0].length, text });
    }
  }
  const out: string[] = [];
  let at = 0;
  for (const run of runs) {
    const r = cardMaskEdits(run.text, false);
    if (r.edits.length === 0) continue;
    totals.cards += r.cards;
    totals.cvv += r.cvv;
    out.push(head.slice(at, run.start), encodeWords(applyMaskEdits(run.text, r.edits, '*')));
    at = run.end;
  }
  if (at === 0) return head;
  out.push(head.slice(at));
  return out.join('');
}

function maskHeaders(head: string, totals: Totals): string {
  const h = maskBytes(head, 'utf-8', false);
  totals.cards += h.cards;
  totals.cvv += h.cvv;
  return maskEncodedWords(h.bytes, totals);
}

function maskPlain(text: string, totals: Totals): string {
  const r = maskBytes(text, 'utf-8', false);
  totals.cards += r.cards;
  totals.cvv += r.cvv;
  return r.bytes;
}

function maskPart(part: string, depth: number, totals: Totals): string {
  const { head, sep, body } = splitHead(part);
  let h = maskHeaders(head, totals);
  if (!sep) return h;
  const type = headerValue(head, 'content-type') ?? '';
  const media = (/^\s*([^;\s]+)/.exec(type)?.[1] ?? 'text/plain').toLowerCase();
  const boundary = param(type, 'boundary');
  if (media.startsWith('multipart/') && boundary && depth < MAX_DEPTH) {
    const delimiter = `--${boundary}`;
    const pieces = body.split(delimiter);
    // pieces[0] is the preamble; each next piece starts with the rest of its delimiter line.
    const out = pieces.map((piece, i) => {
      // The preamble, and the closing delimiter with its epilogue, are plain text.
      if (i === 0 || piece.startsWith('--')) return maskPlain(piece, totals);
      const eol = /^[ \t]*\r?\n/.exec(piece);
      if (!eol) return maskPlain(piece, totals);
      return eol[0] + maskPart(piece.slice(eol[0].length), depth + 1, totals);
    });
    return `${h}${sep}${out.join(delimiter)}`;
  }
  const encoding = (headerValue(head, 'content-transfer-encoding') ?? '').trim().toLowerCase();
  const bytes =
    encoding === 'base64'
      ? Buffer.from(body, 'base64').toString('latin1')
      : encoding === 'quoted-printable'
        ? qpDecode(body)
        : body;
  const found = totals.cards + totals.cvv;
  let masked: string;
  if ((media === 'message/rfc822' || media === 'message/global') && depth < MAX_DEPTH) {
    masked = maskPart(bytes, depth + 1, totals);
  } else {
    const text = media.startsWith('text/');
    const charset = text ? (param(type, 'charset') ?? '').trim().toLowerCase() : null;
    const r = maskBytes(bytes, charset, media === 'text/html');
    totals.cards += r.cards;
    totals.cvv += r.cvv;
    masked = r.bytes;
    if (r.utf8) h = h.replace(/(charset\s*=\s*)(?:"[^"]*"|[^;\s]+)/i, '$1utf-8');
  }
  if (totals.cards + totals.cvv === found) return `${h}${sep}${body}`;
  const eol = sep.startsWith('\r') ? '\r\n' : '\n';
  if (encoding === 'base64') {
    const encoded = wrapBase64(Buffer.from(masked, 'latin1').toString('base64'), eol);
    return `${h}${sep}${encoded}${trailingSpace(body)}`;
  }
  if (encoding === 'quoted-printable') return `${h}${sep}${qpEncode(masked, eol)}`;
  return `${h}${sep}${masked}`;
}

/** Masks card numbers and security codes in a raw RFC 5322 message. */
export function maskRawMessage(raw: Buffer): RawMaskResult {
  const totals = { cards: 0, cvv: 0 };
  const masked = maskPart(raw.toString('latin1'), 0, totals);
  if (totals.cards + totals.cvv === 0) return { raw, cards: 0, cvv: 0 };
  return { raw: Buffer.from(masked, 'latin1'), ...totals };
}
