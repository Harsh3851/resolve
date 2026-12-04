import type { Message } from '@resolve/shared';

/** File names shown to a model per message, and the characters kept of each. */
const MAX_NAMES = 5;
const MAX_NAME_CHARS = 120;

/**
 * The words a model reads for one message (triage, drafts, chat context). A message that is only
 * files (a widget file without a caption, a mail with an empty body; ADR-0023) reads as a
 * bracketed note naming them, e.g. `[Sent a file: invoice.pdf]`, so the model knows the customer
 * sent something it cannot see instead of reading an empty turn. The AI never reads file content
 * (ADR-0022). File names are customer text: callers redact and scan them like the message.
 */
export function messageTextForModel(m: Pick<Message, 'text' | 'attachments'>): string {
  if (m.text.trim().length > 0 || m.attachments.length === 0) return m.text;
  const names = m.attachments.slice(0, MAX_NAMES).map((a) => a.name.slice(0, MAX_NAME_CHARS));
  const more = m.attachments.length - names.length;
  const what = m.attachments.length === 1 ? 'a file' : `${String(m.attachments.length)} files`;
  return `[Sent ${what}: ${names.join(', ')}${more > 0 ? ` and ${String(more)} more` : ''}]`;
}
