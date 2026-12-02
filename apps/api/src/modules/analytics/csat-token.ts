import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/*
 * CSAT survey links (Phase 6): `v1.<base64url(JSON payload)>.<base64url(HMAC-SHA256)>`. The
 * payload names the workspace, ticket, a single-use nonce (also stored on the ticket) and the
 * expiry; the HMAC key is derived from the access-token secret with a fixed label, so a token is
 * worthless for anything else. Tampering, an unknown nonce or expiry all read as "not found".
 */

export interface CsatTokenPayload {
  w: string;
  t: string;
  n: string;
  /** Expiry, unix seconds. */
  e: number;
}

export function csatKey(accessTokenSecret: string): Buffer {
  return createHmac('sha256', accessTokenSecret).update('resolve:csat-link:v1').digest();
}

export function newCsatNonce(): string {
  return randomBytes(16).toString('base64url');
}

export function signCsatToken(key: Buffer, payload: CsatTokenPayload): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = createHmac('sha256', key).update(`v1.${body}`).digest('base64url');
  return `v1.${body}.${mac}`;
}

/** The payload of a valid, unexpired token, or null. */
export function verifyCsatToken(
  key: Buffer,
  token: string,
  nowMs: number,
): CsatTokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1' || !parts[1] || !parts[2]) return null;
  const expected = createHmac('sha256', key).update(`v1.${parts[1]}`).digest();
  const given = Buffer.from(parts[2], 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let p: unknown;
  try {
    p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const v = p as Partial<CsatTokenPayload>;
  if (
    typeof v.w !== 'string' ||
    !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(v.w) ||
    typeof v.t !== 'string' ||
    !/^[a-f0-9]{24}$/.test(v.t) ||
    typeof v.n !== 'string' ||
    typeof v.e !== 'number'
  ) {
    return null;
  }
  if (v.e * 1000 <= nowMs) return null;
  return { w: v.w, t: v.t, n: v.n, e: v.e };
}

/*
 * Inbound redaction. The survey mail is threaded into the ticket (Reply-To plus-address), so a
 * customer who answers it usually quotes it, signed rating links included; a token alone is
 * enough to submit a rating, so stored replies must never carry one an agent could click or
 * copy. Every inbound body is passed through redactCsatTokens before it is stored.
 */
const TOKEN_CHARS = 'A-Za-z0-9_.%-';
/**
 * A survey link's token: `csat#token=<token>`, also percent-encoded inside a link a mail
 * security gateway rewrote (`csat%23token%3D`), continuing across line breaks a client inserted
 * inside the token when it wrapped the quote (`\n> `, `<br>`). The `&rating=` that follows
 * every survey token ends the match.
 */
const CSAT_LINK_TOKEN = new RegExp(
  `(csat(?:#|%23)token(?:=|%3D))[${TOKEN_CHARS}]+(?:(?:\\r?\\n|<br\\s*/?>)[ \\t>]*[${TOKEN_CHARS}]+)*`,
  'gi',
);
/** A bare token anywhere (`v1.<payload>.<43-char HMAC>`), e.g. a link with its prefix cut. */
const CSAT_BARE_TOKEN = /\bv1\.[A-Za-z0-9_-]{40,}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g;

export const CSAT_TOKEN_REDACTED = '[redacted]';

/** The text with every CSAT survey token replaced (links keep their shape, not their token). */
export function redactCsatTokens(text: string): string {
  return text
    .replace(CSAT_LINK_TOKEN, `$1${CSAT_TOKEN_REDACTED}`)
    .replace(CSAT_BARE_TOKEN, CSAT_TOKEN_REDACTED);
}
