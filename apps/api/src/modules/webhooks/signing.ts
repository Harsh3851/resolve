import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/*
 * Outbound webhook signature (ADR-0013, ARCHITECTURE 7.2):
 *   X-Resolve-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, t + "." + rawBody)>
 * During a secret rotation the header carries one `v1=` per valid secret (new first), so a
 * receiver holding either secret verifies. Receivers must reject timestamps older than their
 * tolerance (5 minutes recommended) and dedupe by `X-Resolve-Event-Id`.
 */

export const SIGNATURE_HEADER = 'x-resolve-signature';
export const SIGNATURE_TOLERANCE_SECONDS = 300;

/** A fresh endpoint secret: 256 bits, base64url, recognisable prefix. */
export function newWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`;
}

export function signatureFor(secret: string, timestamp: number, body: string): string {
  return createHmac('sha256', secret)
    .update(`${String(timestamp)}.${body}`)
    .digest('hex');
}

/** The header value for `body` at `timestamp` (unix seconds), signed with every secret. */
export function signWebhook(secrets: readonly string[], timestamp: number, body: string): string {
  const t = Math.floor(timestamp);
  return [`t=${String(t)}`, ...secrets.map((s) => `v1=${signatureFor(s, t, body)}`)].join(',');
}

export type VerifyResult = 'ok' | 'malformed' | 'stale' | 'mismatch';

/**
 * Reference verifier (the same code is documented for receivers in docs/webhooks.md): parses the
 * header, rejects timestamps outside the tolerance (replay protection), and compares every `v1`
 * in constant time.
 */
export function verifyWebhook(
  secret: string,
  header: string | undefined,
  rawBody: string,
  nowSeconds: number,
  toleranceSeconds = SIGNATURE_TOLERANCE_SECONDS,
): VerifyResult {
  if (!header) return 'malformed';
  let t: number | null = null;
  const sigs: string[] = [];
  for (const part of header.split(',')) {
    const [k, v] = part.trim().split('=', 2);
    if (k === 't' && v && /^\d{1,12}$/.test(v)) t = Number(v);
    else if (k === 'v1' && v && /^[a-f0-9]{64}$/.test(v)) sigs.push(v);
  }
  if (t === null || sigs.length === 0) return 'malformed';
  if (Math.abs(nowSeconds - t) > toleranceSeconds) return 'stale';
  const expected = Buffer.from(signatureFor(secret, t, rawBody), 'hex');
  return sigs.some((s) => timingSafeEqual(Buffer.from(s, 'hex'), expected)) ? 'ok' : 'mismatch';
}
