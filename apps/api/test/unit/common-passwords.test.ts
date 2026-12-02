import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/http/errors.js';
import {
  assertPasswordAllowed,
  commonPasswordCount,
  isDeniedPassword,
} from '../../src/modules/auth/common-passwords.js';
import { COMMON_PASSWORDS_DATA } from '../../src/modules/auth/common-passwords-data.js';

/* Server-side deny-list for new passwords (security P2): NCSC/HIBP 100k list, 10+ characters. */

describe('common password deny-list', () => {
  it('ships the 10+ character entries of the 100k list, lower-cased and unique', () => {
    const lines = COMMON_PASSWORDS_DATA.split('\n');
    expect(commonPasswordCount()).toBe(lines.length);
    expect(lines.length).toBeGreaterThan(9_000);
    expect(lines.every((l) => l.length >= 10 && l.length <= 128 && l === l.toLowerCase())).toBe(
      true,
    );
  });

  it.each(['berlusconi', 'stratocaster', 'fidelidade', 'jundian2011xr', 'password01'])(
    'refuses %s in any case',
    (pw) => {
      expect(isDeniedPassword(pw)).toBe(true);
      expect(isDeniedPassword(pw.toUpperCase())).toBe(true);
    },
  );

  it('still refuses what the shared policy refuses (short list, one repeated character)', () => {
    expect(isDeniedPassword('password123')).toBe(true);
    expect(isDeniedPassword('zzzzzzzzzzzz')).toBe(true);
  });

  it.each(['correct horse battery staple', 'Tangerine-Lantern-42', 'stratocaster-in-june-1987'])(
    'accepts %s',
    (pw) => {
      expect(isDeniedPassword(pw)).toBe(false);
    },
  );

  it('reports the field like the shared schema does', () => {
    expect(() => {
      assertPasswordAllowed('Stratocaster', 'newPassword');
    }).toThrow(AppError);
    try {
      assertPasswordAllowed('Stratocaster', 'newPassword');
    } catch (err) {
      expect(err).toMatchObject({
        status: 400,
        code: 'VALIDATION_FAILED',
        details: [
          { path: 'body.newPassword', message: expect.stringContaining('too common') as unknown },
        ],
      });
    }
    expect(() => {
      assertPasswordAllowed('correct horse battery staple', 'password');
    }).not.toThrow();
  });
});
