import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

/*
 * Widget visitor tokens (Phase 7): `v1.<payload base64url>.<HMAC-SHA256 base64url>`. The HMAC key
 * is derived (HKDF-SHA256, own label) from the access-token secret, so no new secret has to be
 * provisioned and rotating ACCESS_TOKEN_SECRET (with the previous secret kept for verification)
 * rotates these too. Tokens are bound to a workspace, a visitor, the publishable-key version, the
 * visitor's current token version (refresh rotates it, so an older token stops working) and the
 * origin the session started from.
 */

export interface VisitorClaims {
  /** Workspace id. */
  ws: string;
  /** Visitor id. */
  vid: string;
  /** Publishable-key version the session started with. */
  kv: number;
  /** Token version; must equal the visitor's current one. */
  tv: number;
  /** Origin the session is bound to. */
  o: string;
  iat: number;
  exp: number;
}

const LABEL = 'resolve widget visitor token v1';

function deriveKey(secret: string): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, 'resolve-widget', LABEL, 32));
}

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

function parseClaims(json: unknown): VisitorClaims | null {
  if (typeof json !== 'object' || json === null) return null;
  const c = json as Record<string, unknown>;
  const int = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  if (
    typeof c['ws'] !== 'string' ||
    !ULID.test(c['ws']) ||
    typeof c['vid'] !== 'string' ||
    !ULID.test(c['vid']) ||
    !int(c['kv']) ||
    !int(c['tv']) ||
    typeof c['o'] !== 'string' ||
    c['o'].length > 255 ||
    !int(c['iat']) ||
    !int(c['exp'])
  ) {
    return null;
  }
  return {
    ws: c['ws'],
    vid: c['vid'],
    kv: c['kv'] as number,
    tv: c['tv'] as number,
    o: c['o'],
    iat: c['iat'] as number,
    exp: c['exp'] as number,
  };
}

export class VisitorTokens {
  private readonly keys: Buffer[];

  /** `secrets[0]` signs; every secret verifies (rotation overlap). */
  constructor(
    secrets: readonly string[],
    readonly ttlSeconds = 3_600,
  ) {
    if (secrets.length === 0) throw new Error('visitor tokens need a secret');
    this.keys = secrets.map(deriveKey);
  }

  private mac(key: Buffer, data: string): Buffer {
    return createHmac('sha256', key).update(data).digest();
  }

  sign(
    claims: Omit<VisitorClaims, 'iat' | 'exp'>,
    nowMs: number,
  ): { token: string; expiresAt: Date } {
    const iat = Math.floor(nowMs / 1000);
    const exp = iat + this.ttlSeconds;
    const body = `v1.${Buffer.from(JSON.stringify({ ...claims, iat, exp })).toString('base64url')}`;
    const [key] = this.keys;
    if (!key) throw new Error('no signing key');
    return {
      token: `${body}.${this.mac(key, body).toString('base64url')}`,
      expiresAt: new Date(exp * 1000),
    };
  }

  /**
   * Verifies signature and expiry. `graceSeconds` accepts a token that expired at most that long
   * ago (refresh only); returns null for anything malformed, forged or expired.
   */
  verify(token: string, nowMs: number, graceSeconds = 0): VisitorClaims | null {
    if (token.length > 1024) return null;
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'v1') return null;
    const [, payload = '', sig = ''] = parts;
    if (!/^[A-Za-z0-9_-]+$/.test(payload) || !/^[A-Za-z0-9_-]{43}$/.test(sig)) return null;
    const presented = Buffer.from(sig, 'base64url');
    const body = `v1.${payload}`;
    const valid = this.keys.some((key) => {
      const expected = this.mac(key, body);
      return expected.length === presented.length && timingSafeEqual(expected, presented);
    });
    if (!valid) return null;
    let claims: VisitorClaims | null;
    try {
      claims = parseClaims(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
    } catch {
      return null;
    }
    if (!claims) return null;
    const now = Math.floor(nowMs / 1000);
    if (claims.exp + graceSeconds <= now || claims.iat > now + 60) return null;
    return claims;
  }
}

/**
 * Identity verification: the tenant's backend signs the (normalised) email with its widget secret,
 * `hex(HMAC-SHA256(secret, email))`, or the expiring form `hex(HMAC-SHA256(secret, email + "|" +
 * expires))` with `expires` in Unix seconds (review L1). Constant-time comparison.
 */
export function verifyIdentitySignature(
  secret: string,
  email: string,
  signature: string,
  expires?: number,
): boolean {
  if (!/^[a-f0-9]{64}$/i.test(signature)) return false;
  const message = expires === undefined ? email : `${email}|${String(expires)}`;
  const expected = createHmac('sha256', secret).update(message, 'utf8').digest();
  const presented = Buffer.from(signature.toLowerCase(), 'hex');
  return presented.length === expected.length && timingSafeEqual(expected, presented);
}
