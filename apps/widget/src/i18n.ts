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
  agentTyping: 'Support is typing...',
  /** `{name}`: the workspace's assistant name. */
  aiTyping: '{name} is typing...',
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
  // Files in the conversation (ADR-0023). `{name}`: the file name.
  files: 'Files',
  filePdf: 'PDF',
  fileImage: 'Image',
  fileOther: 'File',
  previewOf: 'Preview of {name}',
  viewImage: 'View image {name}',
  download: 'Download',
  downloadFile: 'Download {name}',
  closeViewer: 'Close image',
  fileUnavailable: 'Not available',
  downloadFailed: 'The file could not be downloaded. Please try again.',
  fileToSend: 'File to send',
  fileReady: '{name} is ready to send. Add a message if you like, then press Send.',
  fileRemoved: '{name} removed',
  removeFile: 'Remove {name}',
  fileTooLarge: 'That file is too large. Files can be up to 2 MB.',
  fileType: 'Only PNG, JPEG and WebP images and PDF files can be sent.',
  fileNotAccepted:
    'This site is not accepting files right now. You can still describe it in a message.',
  fileFailed: 'The file could not be uploaded. Please check your connection and try again.',
  captionTooLong: 'Your message is too long to send with a file. Please shorten it.',
  uploadsBusy: 'Too many files are being sent right now. Please try again in a moment.',
  // AI answers (ADR-0019). The chip, label and subtitles are fixed by code, never by a model.
  aiChip: 'AI',
  aiAssistant: 'AI assistant',
  aiAnswerLabel: 'Answer from AI assistant',
  preChatAiSubtitle: '{name} · answers from our help centre',
  aiSubtitle: '{name} (AI) · You can ask for a person any time',
  aiResolvedSubtitle: '{name} (AI)',
  humanSubtitle: 'Support team',
  aiNotice:
    '{name}, an AI assistant, answers first from our help articles and can make mistakes. You can ask for a person any time.',
  sources: 'From our help centre:',
  feedbackGroup: 'Was this answer helpful?',
  feedbackPrompt: 'Did this answer your question?',
  feedbackYes: 'Yes, thanks',
  feedbackNo: 'No, talk to a person',
  talkToPerson: 'Talk to a person',
  connecting: 'Connecting...',
  slowAnswer: 'This is taking longer than usual.',
  actionFailed: "Couldn't send that. Please try again.",
  followUpTitle: 'Want a reply by email too? (optional)',
  followUpEmail: 'Email',
  followUpSave: 'Save',
  followUpHint: "We'll only use it for this conversation.",
  followUpSaved: 'Saved. A teammate can follow up at {email}.',
  followUpChange: 'Change email',
  followUpCancel: 'Cancel',
  followUpInvalid: 'Enter a valid email address, such as name@example.com.',
  followUpLimit: 'This email can no longer be changed in this chat.',
  announceAi: 'AI assistant replied',
  announceHandover: 'Connected to the support team',
  announceResolved: 'Chat resolved',
};

export type Strings = typeof en;

const LOCALES: Readonly<Record<string, Partial<Strings>>> = { en };

/** Fills `{name}`-style placeholders; unknown placeholders stay as they are. */
export function fill(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/g, (all, key: string) => values[key] ?? all);
}

/** Strings for `locale` (exact tag, then its language, then `en`). */
export function strings(locale: string): Strings {
  const lang = locale.split('-')[0] ?? 'en';
  return { ...en, ...LOCALES[lang], ...LOCALES[locale] };
}
