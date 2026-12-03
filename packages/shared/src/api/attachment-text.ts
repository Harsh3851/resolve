/*
 * Words for messages that carry files (ADR-0022, ADR-0023). A message may be only files: a widget
 * upload without a caption, or a mail with an empty body. Everything that summarises a message
 * in one line (realtime previews, webhooks, lists) uses these helpers so such a message never
 * shows up blank. Deliberately free of zod: the chat widget imports it and must stay small.
 */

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

/**
 * Before captions became optional (03-12-2026) the widget stored `Attached <file name>` as the
 * text of a file sent without one. True for exactly that stored text on a message with that one
 * file, so displays can leave it out; any other text is the sender's own words.
 */
export function isAutoAttachmentCaption(
  text: string,
  attachments: readonly { readonly name: string }[],
): boolean {
  const only = attachments.length === 1 ? attachments[0] : undefined;
  return only !== undefined && text === `Attached ${only.name}`;
}

/** The text to show for a message: empty when it is only the old automatic caption. */
export function displayMessageText(
  text: string,
  attachments: readonly { readonly name: string }[],
): string {
  return isAutoAttachmentCaption(text, attachments) ? '' : text;
}
