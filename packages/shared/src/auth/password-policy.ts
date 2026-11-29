import * as z from 'zod';

export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 128;

/**
 * Small deny-list of the most common passwords that satisfy the length rule (shorter ones
 * are already rejected by PASSWORD_MIN_LENGTH). Compared case-insensitively.
 */
const COMMON_PASSWORDS: ReadonlySet<string> = new Set([
  '0000000000',
  '0123456789',
  '0987654321',
  '1111111111',
  '1122334455',
  '1234567890',
  '12345678910',
  '1234567891',
  '123456789a',
  '123456789q',
  '123456789012',
  '1234qwerasdf',
  '1q2w3e4r5t',
  '1q2w3e4r5t6y',
  '1qaz2wsx3edc',
  '1qazxsw23edc',
  'a123456789',
  'aaaaaaaaaa',
  'abc1234567',
  'abcdefghij',
  'abcd123456',
  'administrator',
  'asdfghjkl1',
  'asdfghjkl;',
  'baseball123',
  'changeme123',
  'computer123',
  'dragon12345',
  'football123',
  'iloveyou12',
  'iloveyou123',
  'letmein123',
  'letmein1234',
  'liverpool123',
  'master12345',
  'michael123',
  'monkey12345',
  'passw0rd123',
  'password01',
  'password12',
  'password123',
  'password1234',
  'password12345',
  'password123!',
  'password!1',
  'princess123',
  'q1w2e3r4t5',
  'q1w2e3r4t5y6',
  'qazwsxedcrfv',
  'qwerty1234',
  'qwerty12345',
  'qwerty123456',
  'qwertyuiop',
  'qwertyuiop123',
  'resolve123',
  'starwars123',
  'sunshine123',
  'superman123',
  'trustno1234',
  'welcome123',
  'welcome1234',
  'zaq12wsxcde3',
  'zxcvbnm123',
  'zxcvbnmasd',
]);

/** True when the password is on the deny-list or is one character repeated. */
export function isCommonPassword(password: string): boolean {
  const lower = password.toLowerCase();
  return COMMON_PASSWORDS.has(lower) || /^(.)\1*$/su.test(password);
}

/** Password policy for new passwords (sign-up, reset, change, invite acceptance). */
export const newPasswordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `must be at least ${PASSWORD_MIN_LENGTH} characters`)
  .max(PASSWORD_MAX_LENGTH, `must be at most ${PASSWORD_MAX_LENGTH} characters`)
  .refine((value) => !isCommonPassword(value), 'is too common; choose a less predictable password');

/** A password presented for verification (login, re-auth). No policy, only bounds. */
export const presentedPasswordSchema = z.string().min(1).max(PASSWORD_MAX_LENGTH);
