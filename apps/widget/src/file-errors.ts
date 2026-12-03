import { ApiError } from './api.js';
import type { Strings } from './i18n.js';

/**
 * Caption of a file (the composer text), counted like the server's schema counts it: UTF-16 code
 * units, so 1 000 Devanagari or Latin characters fit and an emoji counts as two.
 */
export const CAPTION_MAX_CHARS = 1_000;

/** True when the caption is longer than the server accepts. */
export function captionTooLong(caption: string): boolean {
  return caption.length > CAPTION_MAX_CHARS;
}

/**
 * What to tell the visitor when a file was not sent. Their text can always still go as a
 * message, so a refusal of the file never reads like a failure of the chat.
 */
export function fileErrorMessage(err: unknown, t: Strings): string {
  if (!(err instanceof ApiError)) return t.offline;
  if (err.status === 415) return t.fileType;
  if (err.status === 413) {
    // The site's file allowance (ATTACHMENT_STORAGE_FULL, STORAGE_*) or the file itself.
    return err.reason === 'ATTACHMENT_STORAGE_FULL' || err.reason?.startsWith('STORAGE_')
      ? t.fileNotAccepted
      : t.fileTooLarge;
  }
  // A validation failure here is the caption (the only text field); a malformed or aborted body
  // and a stalled upload (408) are worth another try.
  if (err.status === 400) return err.code === 'VALIDATION_FAILED' ? t.captionTooLong : t.fileFailed;
  if (err.status === 408) return t.fileFailed;
  if (err.status === 503) return t.uploadsBusy;
  if (err.status === 429) return t.rateLimited;
  if (err.reason === 'DEMO_RESTRICTED') return t.fileNotAccepted;
  if (err.status === 403 || err.status === 404) return t.unavailable;
  return t.failed;
}
