import { createHash } from 'node:crypto';
import { ATTACHMENT_LIMITS } from '@resolve/shared';
import PostalMime, { addressParser, type Address } from 'postal-mime';
import sanitizeHtml from 'sanitize-html';
import { maskOptionalHtml, maskPaymentCards } from '../../infra/privacy/card-mask.js';
import { redactCsatTokens } from '../analytics/csat-token.js';

/*
 * Provider-neutral inbound email (ARCHITECTURE 7.1). IMAP (raw MIME), Postmark (JSON), SendGrid
 * and Mailgun (form posts) all normalise to `InboundEmail`, which the pipeline threads, filters
 * and persists. Sizes are capped here; HTML is sanitised before it is ever stored.
 */

export type InboundProvider = 'imap' | 'postmark' | 'sendgrid' | 'mailgun';

export interface InboundAddress {
  address: string;
  name: string | null;
}

export interface InboundAttachment {
  name: string;
  size: number;
  contentType: string;
  sha256: string | null;
  /**
   * The bytes, kept only for files small enough to be stored (ADR-0022: at most
   * ATTACHMENT_LIMITS.maxBytes); never serialised (quarantine copies keep metadata only).
   */
  content?: Uint8Array | undefined;
}

/** Keeps a file's bytes only when it is small enough to be stored. */
export function storableContent(content: Uint8Array): Uint8Array | undefined {
  return content.byteLength > 0 && content.byteLength <= ATTACHMENT_LIMITS.maxBytes
    ? content
    : undefined;
}

export interface InboundEmail {
  provider: InboundProvider;
  /** RFC 5322 Message-ID without angle brackets (synthesised when the sender omitted it). */
  messageId: string;
  inReplyTo: string | null;
  references: string[];
  from: InboundAddress | null;
  to: InboundAddress[];
  cc: InboundAddress[];
  /** Envelope / delivery recipients (Delivered-To, X-Original-To, provider envelope). */
  deliveredTo: string[];
  subject: string;
  text: string;
  /** Allowlist-sanitised HTML, or null. */
  html: string | null;
  attachments: InboundAttachment[];
  attachmentsOmitted: number;
  /** Lower-cased header name -> first value (for loop/auto-reply detection). */
  headers: ReadonlyMap<string, string>;
}

/** Total attachment bytes kept per message (ARCHITECTURE 7.1: 10 MB). */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_TEXT_CHARS = 100_000;
export const MAX_HTML_CHARS = 200_000;
const MAX_REFERENCES = 50;

const MESSAGE_ID = /^[^\s<>]{1,500}$/;

/** `<abc@x>` -> `abc@x`; null when empty or malformed. */
export function normaliseMessageId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const inner = /<([^<>]+)>/.exec(raw)?.[1] ?? raw;
  const id = inner.trim();
  return MESSAGE_ID.test(id) ? id : null;
}

/** All `<id>` tokens of a References / In-Reply-To header, oldest first, capped. */
export function parseMessageIdList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const ids = [...raw.matchAll(/<([^<>\s]+)>/g)]
    .map((m) => m[1] ?? '')
    .filter((id) => MESSAGE_ID.test(id));
  if (ids.length === 0) {
    const single = normaliseMessageId(raw);
    return single ? [single] : [];
  }
  return [...new Set(ids)].slice(-MAX_REFERENCES);
}

const canonical = (address: string) => address.trim().normalize('NFC').toLowerCase();

/** Address-list caps: hostile headers must never produce documents that fail to store. */
export const MAX_ADDRESSES = 50;
const MAX_ADDRESS_CHARS = 254;
const MAX_NAME_CHARS = 200;

function address(raw: string, name: string | undefined): InboundAddress | null {
  const value = canonical(raw);
  if (!value || value.length > MAX_ADDRESS_CHARS) return null;
  const display = name
    ?.replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, MAX_NAME_CHARS);
  return { address: value, name: display === undefined || display === '' ? null : display };
}

function flatten(list: readonly Address[] | undefined): InboundAddress[] {
  const out: InboundAddress[] = [];
  const push = (raw: string | undefined, name: string | undefined) => {
    const a = raw ? address(raw, name) : null;
    if (a && out.length < MAX_ADDRESSES) out.push(a);
  };
  for (const a of list ?? []) {
    if (a.group) {
      for (const m of a.group) push(m.address, m.name);
    } else {
      push(a.address, a.name);
    }
  }
  return out;
}

function cleanList(list: readonly InboundAddress[]): InboundAddress[] {
  return list
    .map((a) => address(a.address, a.name ?? undefined))
    .filter((a): a is InboundAddress => a !== null)
    .slice(0, MAX_ADDRESSES);
}

/** Tolerant attachment metadata: blank names and types get safe defaults, sizes are clamped. */
export function normaliseAttachment(a: InboundAttachment, index: number): InboundAttachment {
  // eslint-disable-next-line no-control-regex -- NUL and line breaks are stripped from file names
  const name = a.name.replace(/[\r\n\u0000]+/g, ' ').trim();
  const type = a.contentType.trim().toLowerCase();
  return {
    name: (name ? name : `attachment-${String(index + 1)}`).slice(0, 255),
    size: Number.isFinite(a.size) && a.size > 0 ? Math.floor(a.size) : 0,
    contentType: /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+/.test(type)
      ? type.slice(0, 127)
      : 'application/octet-stream',
    sha256: a.sha256,
    ...(a.content ? { content: a.content } : {}),
  };
}

/** Parses a header value such as `"Ann" <ann@x.com>, bob@y.com`. */
export function parseAddressList(raw: string | null | undefined): InboundAddress[] {
  if (!raw) return [];
  return flatten(addressParser(raw));
}

const SANITIZE_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    'a',
    'b',
    'blockquote',
    'br',
    'code',
    'div',
    'em',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'hr',
    'i',
    'li',
    'ol',
    'p',
    'pre',
    's',
    'small',
    'span',
    'strong',
    'sub',
    'sup',
    'table',
    'tbody',
    'td',
    'tfoot',
    'th',
    'thead',
    'tr',
    'u',
    'ul',
  ],
  allowedAttributes: {
    a: ['href', 'title', 'rel', 'target'],
    td: ['colspan', 'rowspan'],
    th: ['colspan', 'rowspan'],
  },
  allowedSchemes: ['http', 'https', 'mailto'],
  allowProtocolRelative: false,
  // Content of these is dropped entirely, not unwrapped into text.
  nonTextTags: [
    'script',
    'style',
    'textarea',
    'option',
    'noscript',
    'title',
    'head',
    'iframe',
    'object',
  ],
  disallowedTagsMode: 'discard',
  transformTags: {
    a: sanitizeHtml.simpleTransform('a', { rel: 'noopener noreferrer nofollow', target: '_blank' }),
    // Block tags outside the allowlist stay blocks (re-review 3): discarding them glued a label
    // to the number after it ("Card number4111...").
    ...Object.fromEntries(
      ['address', 'center', 'dd', 'dt', 'footer', 'header', 'label', 'section'].map((tag) => [
        tag,
        () => ({ tagName: 'div', attribs: {} }),
      ]),
    ),
  },
};

/**
 * Allowlist sanitiser for customer and agent HTML: no scripts, styles, event handlers, images
 * (tracking pixels), iframes, forms or non-http(s)/mailto links. Returns null for empty output.
 */
export function sanitizeEmailHtml(html: string | null | undefined): string | null {
  if (!html) return null;
  const clean = sanitizeHtml(html.slice(0, MAX_HTML_CHARS * 2), SANITIZE_OPTIONS).trim();
  return clean.length > 0 ? clean.slice(0, MAX_HTML_CHARS) : null;
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  '#39': "'",
  apos: "'",
  nbsp: ' ',
};

/** Plain text from HTML (for messages without a text part). */
export function htmlToText(html: string): string {
  const withBreaks = html
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*(p|div|li|tr|h[1-6]|blockquote)\s*>/gi, '\n');
  const stripped = sanitizeHtml(withBreaks, {
    allowedTags: [],
    allowedAttributes: {},
    nonTextTags: ['script', 'style', 'head', 'title'],
  });
  return stripped
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_m, e: string) => ENTITIES[e] ?? '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * The text of a mail with no body whose files were all left out (over the size cap): names the
 * files when they are known, so the thread, previews and AI context are not blank.
 */
export function omittedFilesText(count: number, names: readonly string[]): string {
  const files = count === 1 ? 'Attachment' : `${String(count)} attachments`;
  const shown = names.slice(0, 5).map((n) => n.slice(0, 120));
  const more = names.length > shown.length ? `, +${String(names.length - shown.length)} more` : '';
  const list = shown.length > 0 ? `: ${shown.join(', ')}${more}` : '';
  return `(${files} not kept, over the size limit${list})`;
}

/** Keeps attachments in order while their total stays within the cap. */
export function capAttachments(
  list: readonly InboundAttachment[],
  cap = MAX_ATTACHMENT_BYTES,
): { kept: InboundAttachment[]; omitted: number; omittedNames: string[] } {
  const kept: InboundAttachment[] = [];
  const omittedNames: string[] = [];
  let total = 0;
  let omitted = 0;
  for (const a of list) {
    if (total + a.size > cap || kept.length >= 50) {
      omitted++;
      omittedNames.push(a.name);
      continue;
    }
    total += a.size;
    kept.push(a);
  }
  return { kept, omitted, omittedNames };
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Stable id for mail without a Message-ID, so redeliveries still deduplicate. */
export function synthesiseMessageId(parts: readonly (string | null | undefined)[]): string {
  return `missing-${sha256Hex(parts.map((p) => p ?? '').join('\u0000')).slice(0, 40)}@resolve.invalid`;
}

/** Builds the normalised email from its parts (shared by every adapter). */
export function buildInboundEmail(input: {
  provider: InboundProvider;
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  from: InboundAddress | null;
  to: InboundAddress[];
  cc: InboundAddress[];
  deliveredTo: string[];
  subject: string | null;
  text: string | null;
  html: string | null;
  attachments: InboundAttachment[];
  attachmentsOmitted?: number;
  headers: ReadonlyMap<string, string>;
  date?: string | null;
}): InboundEmail {
  // Quoted CSAT survey links are redacted before anything is stored (their token alone could
  // submit the customer's rating); the threading headers are untouched.
  const sanitized = sanitizeEmailHtml(input.html);
  const html = sanitized === null ? null : redactCsatTokens(sanitized);
  const rawText = input.text?.trim() ? input.text : html ? htmlToText(html) : '';
  const text = redactCsatTokens(rawText.slice(0, MAX_TEXT_CHARS * 2).replace(/\r\n?/g, '\n'))
    .slice(0, MAX_TEXT_CHARS)
    .trim();
  const subject = (input.subject ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 250);
  const { kept, omitted, omittedNames } = capAttachments(
    input.attachments.map(normaliseAttachment),
  );
  const allOmitted = omitted + (input.attachmentsOmitted ?? 0);
  return {
    provider: input.provider,
    messageId:
      input.messageId ??
      synthesiseMessageId([input.from?.address, input.date, subject, text.slice(0, 2_000)]),
    inReplyTo: input.inReplyTo,
    references: input.references,
    from: input.from ? address(input.from.address, input.from.name ?? undefined) : null,
    to: cleanList(input.to),
    cc: cleanList(input.cc),
    deliveredTo: input.deliveredTo
      .map(canonical)
      .filter((a) => a.length > 0 && a.length <= MAX_ADDRESS_CHARS)
      .slice(0, MAX_ADDRESSES),
    subject: subject || '(no subject)',
    // A mail that is only files keeps an empty text: the files are its content (ADR-0023).
    // When none of them was kept the text says so, or the message (and its preview) is blank.
    text:
      text ||
      (kept.length > 0
        ? ''
        : allOmitted > 0
          ? omittedFilesText(allOmitted, omittedNames)
          : '(empty message)'),
    html,
    attachments: kept,
    attachmentsOmitted: allOmitted,
    headers: input.headers,
  };
}

function headerMap(entries: Iterable<readonly [string, string]>): Map<string, string> {
  const map = new Map<string, string>();
  for (const [k, v] of entries) {
    const key = k.toLowerCase();
    if (!map.has(key)) map.set(key, v.slice(0, 2_000));
  }
  return map;
}

/** Parses a raw header block (`Name: value` lines with folding) into a header map. */
export function parseHeaderBlock(block: string): Map<string, string> {
  const unfolded = block.replace(/\r?\n[ \t]+/g, ' ');
  const entries: [string, string][] = [];
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) entries.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]);
  }
  return headerMap(entries);
}

export { headerMap };

/** Parses a full RFC 822 message (IMAP source, SendGrid raw mode). */
export async function parseMime(
  raw: Buffer | string,
  provider: InboundProvider,
  opts: { headersOnly?: boolean; omittedForSize?: number } = {},
): Promise<InboundEmail> {
  const mail = await PostalMime.parse(raw, {
    attachmentEncoding: 'arraybuffer',
    maxNestingDepth: 50,
    maxPartCount: 500,
  });
  const headers = headerMap(mail.headers.map((h) => [h.key, h.value] as const));
  const from = flatten(mail.from ? [mail.from] : [])[0] ?? null;
  const deliveredTo = [
    ...mail.headers
      .filter(
        (h) => h.key === 'delivered-to' || h.key === 'x-original-to' || h.key === 'envelope-to',
      )
      .flatMap((h) => parseAddressList(h.value).map((a) => a.address)),
  ];
  const attachments: InboundAttachment[] = mail.attachments.map((a, i) => {
    const content =
      typeof a.content === 'string' ? Buffer.from(a.content, 'utf8') : new Uint8Array(a.content);
    return {
      name: a.filename ?? `attachment-${String(i + 1)}`,
      size: content.byteLength,
      contentType: typeof a.mimeType === 'string' ? a.mimeType : '',
      sha256: sha256Hex(content),
      content: storableContent(content),
    };
  });
  const tooLarge =
    opts.headersOnly === true
      ? `[This message was ${String(opts.omittedForSize ?? 0)} bytes, over the import limit; only its headers were imported.]`
      : null;
  return buildInboundEmail({
    provider,
    messageId: normaliseMessageId(mail.messageId),
    inReplyTo: normaliseMessageId(mail.inReplyTo),
    references: parseMessageIdList(mail.references),
    from,
    to: flatten(mail.to),
    cc: flatten(mail.cc),
    deliveredTo: [...deliveredTo, ...(mail.deliveredTo ? [mail.deliveredTo] : [])],
    subject: mail.subject ?? null,
    text: tooLarge ?? mail.text ?? null,
    html: tooLarge ? null : (mail.html ?? null),
    attachments: tooLarge ? [] : attachments,
    attachmentsOmitted: tooLarge ? 1 : 0,
    headers,
    date: mail.date ?? null,
  });
}

/** Headers kept when a normalised mail is stored for later release (RH3: small payloads). */
const STORED_HEADERS = new Set([
  'authentication-results',
  'received-spf',
  'auto-submitted',
  'precedence',
  'x-autoreply',
  'x-resolve-mailer',
  'list-id',
]);

/**
 * Serialises a normalised mail for the quarantine (admin release, re-review RM1). Only the fields
 * ingestion needs and a few headers are kept; the HTML part is dropped when the result would not
 * fit `maxBytes`. Returns null when even the text alone is too large. Payment card numbers and
 * security codes are masked first, like every stored message (infra/privacy/card-mask.ts).
 */
export function serialiseInbound(input: InboundEmail, maxBytes: number): string | null {
  const email: InboundEmail = {
    ...input,
    subject: maskPaymentCards(input.subject).text,
    text: maskPaymentCards(input.text).text,
    html: maskOptionalHtml(input.html).value,
  };
  const headers = [...email.headers].filter(([k]) => STORED_HEADERS.has(k));
  // File bytes are never copied into the quarantine: a released mail keeps attachment metadata.
  const attachments = email.attachments.map(({ content: _content, ...meta }) => ({
    ...meta,
    name: maskPaymentCards(meta.name).text,
  }));
  const full = JSON.stringify({ ...email, attachments, headers });
  if (Buffer.byteLength(full) <= maxBytes) return full;
  const lean = JSON.stringify({ ...email, attachments, html: null, headers });
  return Buffer.byteLength(lean) <= maxBytes ? lean : null;
}

/** Reverses serialiseInbound (the stored JSON was written by us, but is still validated). */
export function deserialiseInbound(json: string): InboundEmail | null {
  try {
    const v = JSON.parse(json) as Partial<Omit<InboundEmail, 'headers'>> & {
      headers?: unknown;
    };
    if (typeof v.messageId !== 'string' || typeof v.text !== 'string' || !v.provider) return null;
    const headers = Array.isArray(v.headers)
      ? new Map(
          (v.headers as unknown[]).filter(
            (h): h is [string, string] =>
              Array.isArray(h) && typeof h[0] === 'string' && typeof h[1] === 'string',
          ),
        )
      : new Map<string, string>();
    return {
      provider: v.provider,
      messageId: v.messageId,
      inReplyTo: v.inReplyTo ?? null,
      references: v.references ?? [],
      from: v.from ?? null,
      to: v.to ?? [],
      cc: v.cc ?? [],
      deliveredTo: v.deliveredTo ?? [],
      subject: v.subject ?? '',
      // Quarantined before survey links were redacted on ingest: redact on release too.
      text: redactCsatTokens(v.text),
      html: v.html ? redactCsatTokens(v.html) : null,
      attachments: v.attachments ?? [],
      attachmentsOmitted: v.attachmentsOmitted ?? 0,
      headers,
    };
  } catch {
    return null;
  }
}
