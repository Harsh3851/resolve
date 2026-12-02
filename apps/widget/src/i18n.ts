/*
 * Every user-visible string lives here, keyed by locale. `en` is complete; other locales may
 * override any subset and fall back to `en` for the rest (i18n-ready, no runtime dependency).
 */
const en = {
  openChat: 'Open support chat',
  closeChat: 'Close support chat',
  helpLabel: 'How can we help?',
  helpPlaceholder: 'Describe your question',
  messageLabel: 'Message',
  messagePlaceholder: 'Write a reply',
  send: 'Send',
  sending: 'Sending...',
  back: 'Back',
  suggestions: 'Suggested articles',
  typing: 'Support is typing...',
  you: 'You',
  support: 'Support',
  newMessage: 'New message from support',
  loading: 'Loading...',
  offline: 'Connection lost. Reconnecting...',
  rateLimited: 'You are sending messages too quickly. Please wait a moment.',
  unavailable: 'Chat is not available right now.',
  identityRejected: 'We could not verify your account. Please sign in again.',
  conversationEnded: 'This conversation has ended. Send a message to start a new one.',
  failed: 'Something went wrong. Please try again.',
  emptyMessage: 'Write a message first.',
  attachFile: 'Attach an image or PDF',
  attachment: 'Attachment',
  fileTooLarge: 'That file is too large. Files can be up to 2 MB.',
  fileType: 'Only PNG, JPEG and WebP images and PDF files can be sent.',
  fileNotAccepted:
    'This site is not accepting files right now. You can still describe it in a message.',
  fileFailed: 'The file could not be uploaded. Please check your connection and try again.',
  captionTooLong: 'Your message is too long to send with a file. Please shorten it.',
  uploadsBusy: 'Too many files are being sent right now. Please try again in a moment.',
};

export type Strings = typeof en;

const LOCALES: Readonly<Record<string, Partial<Strings>>> = { en };

/** Strings for `locale` (exact tag, then its language, then `en`). */
export function strings(locale: string): Strings {
  const lang = locale.split('-')[0] ?? 'en';
  return { ...en, ...LOCALES[lang], ...LOCALES[locale] };
}
