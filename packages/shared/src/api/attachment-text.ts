/*
 * Words for messages that carry files (ADR-0022, ADR-0023). A message may be only files: a widget
 * upload without a caption, or a mail with an empty body. Everything that summarises a message
 * in one line (realtime previews, webhooks, lists) uses these helpers so such a message never
 * shows up blank. The file limits and safe file names live here too. Deliberately free of zod:
 * the chat widget imports this module and must stay small.
 */

/** Attachment content limits (ADR-0022): small files of four types, verified by their bytes. */
export const ATTACHMENT_LIMITS = {
  maxBytes: 2 * 1024 * 1024,
  maxPerMessage: 5,
  types: ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'],
} as const;
export type AttachmentContentType = (typeof ATTACHMENT_LIMITS.types)[number];

/** File name extensions that match each stored type (the first is used when one is missing). */
const ATTACHMENT_EXTENSIONS: Readonly<Record<AttachmentContentType, readonly string[]>> = {
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/webp': ['webp'],
  'application/pdf': ['pdf'],
};

/**
 * A file name as stored and shown: the base name only (no folders), NFC, without control
 * characters (`\p{Cc}`) or invisible format characters (`\p{Cf}`: bidi overrides such as U+202E
 * that make `invoice\u202Efdp.exe` display as `invoiceexe.pdf`, zero-width characters), at most
 * 255 characters; `fallback` when nothing is left.
 */
export function safeFileName(raw: string, fallback = 'attachment'): string {
  const base = (raw.split(/[\\/]/).pop() ?? '')
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim();
  return base.slice(0, 255) || fallback;
}

/**
 * The name a stored file is saved under: its extension always matches its verified type (from
 * the bytes), so `receipt.html` holding a PNG downloads as `receipt.png` and can never be opened
 * as a page. A name that already has a matching extension is kept.
 */
export function attachmentFileName(name: string, type: AttachmentContentType): string {
  const clean = safeFileName(name);
  const allowed = ATTACHMENT_EXTENSIONS[type];
  const dot = clean.lastIndexOf('.');
  const ext = dot > 0 ? clean.slice(dot + 1).toLowerCase() : '';
  if (allowed.includes(ext)) return clean;
  const stem = (dot > 0 ? clean.slice(0, dot) : clean).replace(/\.+$/, '') || 'attachment';
  return `${stem.slice(0, 250)}.${allowed[0] ?? 'bin'}`;
}

/** True when `type` is one of the stored attachment types. */
export const isAttachmentContentType = (type: string): type is AttachmentContentType =>
  (ATTACHMENT_LIMITS.types as readonly string[]).includes(type);

/** The longest one-line preview of a message (realtime events, webhooks). */
export const MESSAGE_PREVIEW_MAX_CHARS = 280;

/** "📎 1 attachment", "📎 3 attachments". */
export function attachmentCountLabel(count: number): string {
  return `📎 ${String(count)} ${count === 1 ? 'attachment' : 'attachments'}`;
}

/**
 * One line that stands for a message: its text with whitespace folded, at most
 * MESSAGE_PREVIEW_MAX_CHARS characters, or the attachment label when it has no text but files.
 * Empty only for a message with neither.
 */
export function messagePreview(text: string, attachmentCount: number): string {
  const line = text.replace(/\s+/g, ' ').trim().slice(0, MESSAGE_PREVIEW_MAX_CHARS);
  if (line.length > 0) return line;
  return attachmentCount > 0 ? attachmentCountLabel(attachmentCount) : '';
}

/** The caption the widget stored for a file sent without one, before 03-12-2026. */
const AUTO_CAPTION = 'Attached ';

/**
 * Before captions became optional (03-12-2026) the widget stored `Attached <file name>` as the
 * text of a file sent without one. True for exactly that stored text on a message with that one
 * file, so displays can leave it out; any other text is the sender's own words. The caption
 * kept the name as sent while the stored name may have had its extension corrected to the
 * verified type ("Attached shot" for `shot.png`), so both names match.
 */
export function isAutoAttachmentCaption(
  text: string,
  attachments: readonly { readonly name: string; readonly contentType?: string }[],
): boolean {
  const only = attachments.length === 1 ? attachments[0] : undefined;
  if (only === undefined || !text.startsWith(AUTO_CAPTION)) return false;
  if (text === `${AUTO_CAPTION}${only.name}`) return true;
  const sent = text.slice(AUTO_CAPTION.length);
  const type = only.contentType;
  return (
    sent.trim().length > 0 &&
    type !== undefined &&
    isAttachmentContentType(type) &&
    attachmentFileName(sent, type) === only.name
  );
}

/** The text to show for a message: empty when it is only the old automatic caption. */
export function displayMessageText(
  text: string,
  attachments: readonly { readonly name: string; readonly contentType?: string }[],
): string {
  return isAutoAttachmentCaption(text, attachments) ? '' : text;
}
