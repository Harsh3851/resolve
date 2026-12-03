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
 *   byte for byte (ASCII digits only; UTF-16 with a byte-order mark as UTF-16, in place): a card
 *   typed into a CSV or plain text attachment is masked, text inside compressed formats (PDF
 *   streams, DOCX) is not.
 * - Nested messages (`message/rfc822`) are walked like the outer one; multipart bodies are split
 *   on their exact delimiter lines (quoted boundary or not, trailing spaces ignored).
 * - Headers, including RFC 2047 encoded words (`=?UTF-8?Q?...?=`, adjacent words joined): a
 *   masked run of encoded words is written back as folded UTF-8 base64 encoded words. In
 *   Content-Type and Content-Disposition only the attachment name parameters (`name`,
 *   `filename`, RFC 2231 `filename*` and its sections) are masked; the type, boundary, charset
 *   and Content-Transfer-Encoding are the message's structure and never touched.
 *
 * Bounded: 20 nesting levels, then the rest is masked as plain text; every pass is linear in the
 * message size. A hard budget (re-review 3) caps the copy at 8 MB of parts and 10 s; past it,
 * parts are left out or only the main headers are kept, and the copy says so in a header.
 */

export interface RawMaskResult {
  raw: Buffer;
  cards: number;
  cvv: number;
  /** Set when the copy is not the whole message (over the size cap or the time budget). */
  note: string | null;
}

export interface RawMaskOptions {
  /** Parts past this many bytes are left out of the copy (whole parts: no card is cut). */
  maxBytes?: number;
  /** Past this, no further part is started: the copy keeps only the masked main headers. */
  budgetMs?: number;
  now?: () => number;
}

/** Re-review 3: masking a 15 MB adversarial message took 25-33 s and blocked the poller. */
export const MAX_MASK_BYTES = 8 * 1024 * 1024;
export const MASK_BUDGET_MS = 10_000;

interface Totals {
  cards: number;
  cvv: number;
  deadline: number;
  now: () => number;
  /** Bytes the copy may still take; parts that do not fit are left out. */
  bytesLeft: number;
  truncated: boolean;
}

class OverBudget extends Error {}
class TooLarge extends Error {}

function checkBudget(totals: Totals): void {
  if (totals.now() > totals.deadline) throw new OverBudget('card masking over budget');
}

function spend(totals: Totals, bytes: number): void {
  if (bytes > totals.bytesLeft) throw new TooLarge('part over the masking cap');
  totals.bytesLeft -= bytes;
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
 * Each [start, end) byte pair of `edits` becomes one `*`: written into a buffer when every pair is
 * one byte (ASCII digits: the common case, no string rebuilding), spliced otherwise.
 */
function replaceBytes(bytes: string, edits: Int32Array): string {
  for (let e = 0; e < edits.length; e += 2) {
    if ((edits[e + 1] ?? 0) - (edits[e] ?? 0) !== 1) return applyMaskEdits(bytes, edits, '*');
  }
  const buf = Buffer.from(bytes, 'latin1');
  for (let e = 0; e < edits.length; e += 2) buf[edits[e] ?? 0] = 42;
  return buf.toString('latin1');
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
    const bom = bytes.charCodeAt(0) * 256 + bytes.charCodeAt(1);
    if (bom === 0xfffe || bom === 0xfeff) return maskUtf16(bytes, bom === 0xfffe);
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
  if (map) {
    const edits = map === 'identity' ? r.edits : r.edits.map((k) => map[k] ?? 0);
    return { bytes: replaceBytes(bytes, edits), cards: r.cards, cvv: r.cvv, utf8: false };
  }
  const masked = Buffer.from(applyMaskEdits(text, r.edits, '*'), 'utf8').toString('latin1');
  return { bytes: masked, cards: r.cards, cvv: r.cvv, utf8: true };
}

/**
 * A UTF-16 attachment with a byte-order mark (Excel "Unicode text" exports): searched as text,
 * each masked digit's two bytes become a UTF-16 `*`, so the file stays valid UTF-16.
 */
function maskUtf16(
  bytes: string,
  littleEndian: boolean,
): { bytes: string; cards: number; cvv: number; utf8: boolean } {
  const buf = Buffer.from(bytes, 'latin1');
  const text = new TextDecoder(littleEndian ? 'utf-16le' : 'utf-16be').decode(buf.subarray(2));
  const r = cardMaskEdits(text, false);
  if (r.edits.length === 0) return { bytes, cards: 0, cvv: 0, utf8: false };
  for (let e = 0; e < r.edits.length; e += 2) {
    for (let u = r.edits[e] ?? 0; u < (r.edits[e + 1] ?? 0); u++) {
      const at = 2 + 2 * u;
      buf[at] = littleEndian ? 42 : 0;
      buf[at + 1] = littleEndian ? 0 : 42;
    }
  }
  return { bytes: buf.toString('latin1'), cards: r.cards, cvv: r.cvv, utf8: false };
}

function splitHead(part: string): { head: string; sep: string; body: string } {
  // A part without headers starts with its blank line.
  const lead = /^\r?\n/.exec(part);
  if (lead) return { head: '', sep: lead[0], body: part.slice(lead[0].length) };
  const m = /\r?\n\r?\n/.exec(part);
  if (!m) return { head: part, sep: '', body: '' };
  return { head: part.slice(0, m.index), sep: m[0], body: part.slice(m.index + m[0].length) };
}

/** Patterns built once per header or parameter name (one message may have 10^6 parts). */
const patterns = new Map<string, RegExp>();
const pattern = (key: string, source: string, flags: string) => {
  let re = patterns.get(key);
  if (!re) {
    re = new RegExp(source, flags);
    patterns.set(key, re);
  }
  return re;
};

/** A header's value, folded lines joined (first occurrence). */
function headerValue(head: string, name: string): string | null {
  const m = pattern(`h:${name}`, `^${name}:[ \\t]*([^\\n]*(?:\\n[ \\t][^\\n]*)*)`, 'im').exec(head);
  return m ? (m[1] ?? '').replace(/\r?\n[ \t]+/g, ' ').replace(/\r$/, '') : null;
}

/** A Content-Type parameter (quoted or not; surrounding spaces ignored). */
function param(value: string, name: string): string | null {
  const m = pattern(
    `p:${name}`,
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

/**
 * UTF-8 base64 encoded words, at most 30 code points each (well under 75 characters), one per
 * folded line, so a long masked header never exceeds the 998-character line limit.
 */
function encodeWords(text: string, eol: string): string {
  const points = Array.from(text);
  const words: string[] = [];
  for (let k = 0; k < points.length; k += 30) {
    const chunk = points.slice(k, k + 30).join('');
    words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`);
  }
  return words.join(`${eol} `);
}

/** Encoded words in a header block (runs separated only by whitespace are one text). */
function maskEncodedWords(head: string, totals: Totals, inline = false): string {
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
    // The head's own line ends (CRLF unless it uses bare LF); inside a parameter, one line.
    const eol = inline ? '' : head.includes('\n') && !head.includes('\r\n') ? '\n' : '\r\n';
    out.push(head.slice(at, run.start), encodeWords(applyMaskEdits(run.text, r.edits, '*'), eol));
    at = run.end;
  }
  if (at === 0) return head;
  out.push(head.slice(at));
  return out.join('');
}

function maskHeaderText(head: string, totals: Totals, inline = false): string {
  if (head === '') return head;
  const h = maskBytes(head, 'utf-8', false);
  totals.cards += h.cards;
  totals.cvv += h.cvv;
  return maskEncodedWords(h.bytes, totals, inline);
}

/**
 * Header fields that carry the message's structure (re-review 3: a Python-style boundary
 * `===============<19 digits>==` was masked in the header but not on its delimiter lines, which
 * broke the message). The media type, boundary, charset and Content-Transfer-Encoding are never
 * touched; only the attachment name parameters are masked (maskNameParams).
 */
const STRUCTURAL = /^(?:content-type|content-disposition|content-transfer-encoding)[ \t]*:/i;

interface Param {
  attr: string;
  start: number;
  end: number;
  quoted: boolean;
}

/** A Content-Type / Content-Disposition field's parameters, each value's [start, end). */
function fieldParams(field: string): Param[] {
  const out: Param[] = [];
  const n = field.length;
  const space = (c: string | undefined) => c === ' ' || c === '\t' || c === '\r' || c === '\n';
  let k = field.indexOf(':') + 1;
  // The type (or disposition) itself, up to the first ';' outside quotes.
  for (let quoted = false; k < n && (quoted || field[k] !== ';'); k++) {
    if (field[k] === '"') quoted = !quoted;
    else if (quoted && field[k] === '\\') k++;
  }
  while (k < n) {
    k++; // the ';'
    const a = k;
    while (k < n && field[k] !== '=' && field[k] !== ';') k++;
    if (k >= n || field[k] === ';') continue;
    const attr = field.slice(a, k).trim().toLowerCase();
    k++;
    while (k < n && space(field[k])) k++;
    if (field[k] === '"') {
      const start = ++k;
      while (k < n && field[k] !== '"') k += field[k] === '\\' ? 2 : 1;
      out.push({ attr, start, end: Math.min(k, n), quoted: true });
      while (k < n && field[k] !== ';') k++;
    } else {
      const start = k;
      while (k < n && field[k] !== ';') k++;
      let end = k;
      while (end > start && space(field[end - 1])) end--;
      out.push({ attr, start, end, quoted: false });
    }
  }
  return out;
}

/** `name`, `filename`, and their RFC 2231 forms (`filename*`, `filename*0*`, `name*1`...). */
const NAME_ATTR = /^(file)?name(?:\*([0-9]{1,3}))?(\*)?$/;

/**
 * Masks card digits in the attachment name parameters of one Content-Type or
 * Content-Disposition field, in place: a plain value as header text (RFC 2047 encoded words
 * re-encoded on one line), an RFC 2231 value across all its sections (percent-decoded, a
 * masked digit written as `%2A` in an extended section). Other parameters are left as they are.
 */
function maskNameParams(field: string, totals: Totals): string {
  if (!/name/i.test(field)) return field;
  const groups = new Map<string, { index: number; p: Param; ext: boolean }[]>();
  for (const p of fieldParams(field)) {
    const m = NAME_ATTR.exec(p.attr);
    if (!m) continue;
    const key = `${m[1] ?? ''}name${m[2] !== undefined || m[3] !== undefined ? '*' : ''}`;
    const list = groups.get(key) ?? [];
    list.push({ index: Number(m[2] ?? 0), p, ext: m[3] !== undefined });
    groups.set(key, list);
  }
  const edits: [number, number, string][] = [];
  // Per-byte RFC 2231 edits: the span from `k` to spanEnd[k] becomes `*` (1) or `%2A` (2).
  let mark: Uint8Array | null = null;
  let spanEnd: Int32Array | null = null;
  for (const [key, list] of groups) {
    if (!key.endsWith('*')) {
      for (const { p } of list) {
        const value = field.slice(p.start, p.end);
        let masked = maskHeaderText(value, totals, true);
        if (masked === value) continue;
        if (!p.quoted && /[\s;"]/.test(masked)) masked = `"${masked}"`;
        edits.push([p.start, p.end, masked]);
      }
      continue;
    }
    list.sort((a, b) => a.index - b.index);
    // The value's bytes across its sections, each byte's source span and section kind.
    let size = 0;
    for (const { p } of list) size += p.end - p.start;
    const raw = new Uint8Array(size);
    const from = new Int32Array(size);
    const to = new Int32Array(size);
    const pct = new Uint8Array(size);
    let nb = 0;
    let charset = 'utf-8';
    for (const [s, { p, ext }] of list.entries()) {
      let k = p.start;
      if (ext && s === 0) {
        const q1 = field.indexOf("'", k);
        const q2 = q1 === -1 || q1 >= p.end ? -1 : field.indexOf("'", q1 + 1);
        if (q2 !== -1 && q2 < p.end) {
          charset = field.slice(k, q1).trim().toLowerCase();
          k = q2 + 1;
        }
      }
      while (k < p.end) {
        let len = 1;
        let byte = field.charCodeAt(k);
        const h1 = hexValue(field.charCodeAt(k + 1));
        const h2 = hexValue(field.charCodeAt(k + 2));
        if (ext && byte === 37 && h1 >= 0 && h2 >= 0 && k + 2 < p.end) {
          byte = h1 * 16 + h2;
          len = 3;
        } else if (p.quoted && byte === 92 && k + 1 < p.end) {
          byte = field.charCodeAt(k + 1);
          len = 2;
        }
        raw[nb] = byte & 0xff;
        from[nb] = k;
        to[nb] = k + len;
        pct[nb++] = ext ? 1 : 0;
        k += len;
      }
    }
    const bytes = Buffer.from(raw.buffer, 0, nb).toString('latin1');
    let text = bytes;
    let offsets: Int32Array | null = null;
    if (UTF8_LABELS.has(charset) && /[^ -~\t\r\n]/.test(bytes))
      ({ text, offsets } = decodeUtf8(bytes));
    const r = cardMaskEdits(text, false);
    if (r.edits.length === 0) continue;
    totals.cards += r.cards;
    totals.cvv += r.cvv;
    mark ??= new Uint8Array(field.length);
    spanEnd ??= new Int32Array(field.length);
    for (let e = 0; e < r.edits.length; e += 2) {
      for (let u = r.edits[e] ?? 0; u < (r.edits[e + 1] ?? 0); u++) {
        const b1 = offsets ? (offsets[u + 1] ?? nb) : u + 1;
        // Every byte of a masked character (a full-width digit is three).
        for (let b = offsets ? (offsets[u] ?? 0) : u; b < b1; b++) {
          const k = from[b] ?? 0;
          mark[k] = pct[b] ? 2 : 1;
          spanEnd[k] = to[b] ?? 0;
        }
      }
    }
  }
  if (edits.length === 0 && !mark) return field;
  edits.sort((a, b) => a[0] - b[0]);
  // The field is bytes (latin1); a masked byte never grows by more than two.
  const src = Buffer.from(field, 'latin1');
  const out = Buffer.alloc(src.length * 3 + edits.reduce((n, e) => n + e[2].length, 0));
  let o = 0;
  let next = 0;
  for (let k = 0; k < src.length;) {
    const edit = edits[next];
    if (edit?.[0] === k) {
      o += out.write(edit[2], o, 'latin1');
      k = edit[1];
      next++;
    } else if (mark?.[k]) {
      if (mark[k] === 2) o += out.write('%2A', o, 'latin1');
      else out[o++] = 42;
      k = spanEnd?.[k] ?? k + 1;
    } else {
      out[o++] = src[k] ?? 0;
      k++;
    }
  }
  return out.toString('latin1', 0, o);
}

/** One header field (its folded lines included): [start, end) from `at`. */
function fieldEnd(head: string, at: number): number {
  let end = at;
  do {
    const nl = head.indexOf('\n', end);
    end = nl === -1 ? head.length : nl + 1;
  } while (end < head.length && (head[end] === ' ' || head[end] === '\t'));
  return end;
}

function maskHeaders(head: string, totals: Totals): string {
  const out: string[] = [];
  let pending = 0; // start of the run of maskable fields
  for (let at = 0; at < head.length;) {
    const end = fieldEnd(head, at);
    if (STRUCTURAL.test(head.slice(at, at + 40))) {
      const field = head.slice(at, end);
      const kept = /^content-transfer/i.test(field) ? field : maskNameParams(field, totals);
      out.push(maskHeaderText(head.slice(pending, at), totals), kept);
      pending = end;
    }
    at = end;
  }
  if (pending === 0) return maskHeaderText(head, totals);
  out.push(maskHeaderText(head.slice(pending), totals));
  return out.join('');
}

/** The part's own Content-Type field says charset=utf-8 (re-review 3: not the first charset=). */
function setUtf8Charset(head: string): string {
  const m = /^content-type[ \t]*:[^\n]*(?:\n[ \t][^\n]*)*/im.exec(head);
  if (!m) return head;
  const field = m[0];
  const fixed = /;\s*charset\s*=/i.test(field)
    ? field.replace(/(;\s*charset\s*=\s*)(?:"[^"]*"|[^;\s]+)/i, '$1utf-8')
    : field.replace(/(\r?)$/, '; charset=utf-8$1');
  return `${head.slice(0, m.index)}${fixed}${head.slice(m.index + field.length)}`;
}

/**
 * A multipart body split on its delimiter lines only (like String#split): "--boundary" at a line
 * start, then an optional "--", blanks and the line end. A boundary that is a prefix of another
 * (`b1`, `b1-alt`) or the delimiter inside a line does not split (re-review 3).
 */
function splitParts(body: string, delimiter: string): string[] {
  const pieces: string[] = [];
  let from = 0;
  for (let k = body.indexOf(delimiter); k !== -1; k = body.indexOf(delimiter, k + 1)) {
    if (k > 0 && body.charCodeAt(k - 1) !== 10) continue;
    let e = k + delimiter.length;
    if (body.startsWith('--', e)) e += 2;
    while (body[e] === ' ' || body[e] === '\t') e++;
    if (e < body.length && body[e] !== '\n' && !(body[e] === '\r' && body[e + 1] === '\n'))
      continue;
    pieces.push(body.slice(from, k));
    from = k + delimiter.length;
  }
  pieces.push(body.slice(from));
  return pieces;
}

function maskPlain(text: string, totals: Totals): string {
  checkBudget(totals);
  spend(totals, text.length);
  const r = maskBytes(text, 'utf-8', false);
  totals.cards += r.cards;
  totals.cvv += r.cvv;
  return r.bytes;
}

function maskPart(part: string, depth: number, totals: Totals): string {
  checkBudget(totals);
  const { head, sep, body } = splitHead(part);
  spend(totals, head.length + sep.length);
  let h = maskHeaders(head, totals);
  if (!sep) return h;
  const type = headerValue(head, 'content-type') ?? '';
  const media = (/^\s*([^;\s]+)/.exec(type)?.[1] ?? 'text/plain').toLowerCase();
  const boundary = param(type, 'boundary');
  if (media.startsWith('multipart/') && boundary && depth < MAX_DEPTH) {
    const delimiter = `--${boundary}`;
    const pieces = splitParts(body, delimiter);
    // pieces[0] is the preamble; each next piece starts with the rest of its delimiter line.
    const out: string[] = [];
    for (const [i, piece] of pieces.entries()) {
      try {
        // The preamble, and the closing delimiter with its epilogue, are plain text.
        const eol = /^[ \t]*\r?\n/.exec(piece);
        out.push(
          i === 0 || piece.startsWith('--') || !eol
            ? maskPlain(piece, totals)
            : eol[0] + maskPart(piece.slice(eol[0].length), depth + 1, totals),
        );
      } catch (err) {
        if (!(err instanceof TooLarge)) throw err;
        // Over the cap: a preamble is dropped; from a part on, the multipart is closed here.
        totals.truncated = true;
        if (i === 0) {
          out.push('');
          continue;
        }
        totals.bytesLeft = 0;
        out.push(`--${sep.startsWith('\r') ? '\r\n' : '\n'}`);
        break;
      }
    }
    return `${h}${sep}${out.join(delimiter)}`;
  }
  const nested = (media === 'message/rfc822' || media === 'message/global') && depth < MAX_DEPTH;
  if (!nested) spend(totals, body.length);
  const encoding = (headerValue(head, 'content-transfer-encoding') ?? '').trim().toLowerCase();
  const bytes =
    encoding === 'base64'
      ? Buffer.from(body, 'base64').toString('latin1')
      : encoding === 'quoted-printable'
        ? qpDecode(body)
        : body;
  const found = totals.cards + totals.cvv;
  let masked: string;
  if (nested) {
    masked = maskPart(bytes, depth + 1, totals);
  } else {
    const text = media.startsWith('text/');
    const charset = text ? (param(type, 'charset') ?? '').trim().toLowerCase() : null;
    const r = maskBytes(bytes, charset, media === 'text/html');
    totals.cards += r.cards;
    totals.cvv += r.cvv;
    masked = r.bytes;
    if (r.utf8) h = setUtf8Charset(h);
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

/** Main header fields kept when the body has to be dropped. */
const KEPT_FIELDS =
  /^(?:from|to|cc|reply-to|subject|date|message-id|in-reply-to|references|delivered-to|return-path)[ \t]*:/i;

/**
 * The copy when masking ran past its budget: the main header fields (masked, from the first
 * 64 KB) and the note as a plain-text body. Bounded whatever the message.
 */
function budgetCopy(message: string, note: string, totals: Totals): string {
  const { head } = splitHead(message.slice(0, 64 * 1024));
  const kept: string[] = [];
  for (let at = 0; at < head.length;) {
    const end = fieldEnd(head, at);
    const field = head.slice(at, end);
    if (KEPT_FIELDS.test(field)) kept.push(field.endsWith('\n') ? field : `${field}\r\n`);
    at = end;
  }
  totals.deadline = Infinity;
  const fields = maskHeaderText(kept.join(''), totals);
  return `X-Resolve-Quarantine-Note: ${note}\r\n${fields}MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${note}\r\n`;
}

/**
 * Masks card numbers and security codes in a raw RFC 5322 message, within a hard budget
 * (re-review 3): parts past `maxBytes` are left out (whole parts, a multipart is closed early),
 * and once `budgetMs` has passed no further part is started; a message that cannot be masked
 * within either keeps only its masked main headers. The copy then starts with an
 * `X-Resolve-Quarantine-Note` header and `note` says why.
 */
export function maskRawMessage(raw: Buffer, options: RawMaskOptions = {}): RawMaskResult {
  const maxBytes = options.maxBytes ?? MAX_MASK_BYTES;
  const budgetMs = options.budgetMs ?? MASK_BUDGET_MS;
  const now = options.now ?? (() => performance.now());
  const totals: Totals = {
    cards: 0,
    cvv: 0,
    now,
    deadline: now() + budgetMs,
    bytesLeft: maxBytes,
    truncated: false,
  };
  const message = raw.toString('latin1');
  let masked: string;
  try {
    masked = maskPart(message, 0, totals);
  } catch (err) {
    if (!(err instanceof OverBudget) && !(err instanceof TooLarge)) throw err;
    const note =
      err instanceof OverBudget
        ? `body omitted from this copy: card masking ran past its ${String(budgetMs)} ms budget`
        : `body omitted from this copy: over the ${String(maxBytes)}-byte card masking cap`;
    const copy = budgetCopy(message, note, totals);
    return { raw: Buffer.from(copy, 'latin1'), cards: totals.cards, cvv: totals.cvv, note };
  }
  if (totals.truncated) {
    const note = `parts after the first ${String(maxBytes)} bytes left out of this copy (card masking cap)`;
    const copy = `X-Resolve-Quarantine-Note: ${note}\r\n${masked}`;
    return { raw: Buffer.from(copy, 'latin1'), cards: totals.cards, cvv: totals.cvv, note };
  }
  if (totals.cards + totals.cvv === 0) return { raw, cards: 0, cvv: 0, note: null };
  return { raw: Buffer.from(masked, 'latin1'), cards: totals.cards, cvv: totals.cvv, note: null };
}
