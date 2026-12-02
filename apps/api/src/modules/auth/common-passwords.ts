import { isCommonPassword } from '@resolve/shared';
import { AppError } from '../../http/errors.js';
import { COMMON_PASSWORDS_DATA } from './common-passwords-data.js';

/*
 * Server-side deny-list for new passwords (security P2). The shared policy (min 10 characters, a
 * short list and repeated characters) also runs in the browser; the API additionally refuses every
 * password of 10+ characters from the NCSC/HIBP "100k most used" list (about 9 100 entries, about
 * 105 kB, kept out of the web bundle). Compared case-insensitively, as the shared check is.
 */

let list: ReadonlySet<string> | null = null;

/** Built on first use: the module costs nothing until someone sets a password. */
function commonList(): ReadonlySet<string> {
  list ??= new Set(COMMON_PASSWORDS_DATA.split('\n'));
  return list;
}

export const COMMON_PASSWORD_MESSAGE = 'is too common; choose a less predictable password';

/** True when the password is on the shared policy list or the server-side deny-list. */
export function isDeniedPassword(password: string): boolean {
  return isCommonPassword(password) || commonList().has(password.normalize('NFC').toLowerCase());
}

/** Throws the same 400 VALIDATION_FAILED the shared schema produces, for the named field. */
export function assertPasswordAllowed(password: string, field: 'password' | 'newPassword'): void {
  if (isDeniedPassword(password)) {
    throw new AppError(400, 'VALIDATION_FAILED', 'Request validation failed', [
      { path: `body.${field}`, message: COMMON_PASSWORD_MESSAGE },
    ]);
  }
}

/** Entries in the server-side list (tests, docs). */
export function commonPasswordCount(): number {
  return commonList().size;
}
