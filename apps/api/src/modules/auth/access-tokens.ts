import { createHash } from 'node:crypto';
import { errors as joseErrors, jwtVerify, SignJWT, type JWTPayload } from 'jose';
import { ulid } from '../../infra/ids.js';

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const ACCESS_TOKEN_ISSUER = 'resolve-api';
export const ACCESS_TOKEN_AUDIENCE = 'resolve-web';
const ALG = 'HS256';

export interface AccessClaims {
  userId: string;
  /** Session (refresh-token family) the token was issued for. */
  sessionId: string;
}

interface Key {
  kid: string;
  secret: Uint8Array;
}

/** Key id = first 16 hex chars of SHA-256(secret): rotation needs no extra configuration. */
function toKey(secret: string): Key {
  return {
    kid: createHash('sha256').update(secret).digest('hex').slice(0, 16),
    secret: new TextEncoder().encode(secret),
  };
}

export class AccessTokenError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AccessTokenError';
  }
}

/** HS256 access tokens (ADR-0006): 15 min, `kid` header, claims sub/sid/jti/iat/exp/iss/aud. */
export class AccessTokens {
  private readonly current: Key;
  private readonly keys: ReadonlyMap<string, Key>;

  constructor(secret: string, previousSecret?: string) {
    this.current = toKey(secret);
    const keys = new Map<string, Key>([[this.current.kid, this.current]]);
    if (previousSecret) {
      const prev = toKey(previousSecret);
      keys.set(prev.kid, prev);
    }
    this.keys = keys;
  }

  async sign(claims: AccessClaims, now = Date.now()): Promise<string> {
    const iat = Math.floor(now / 1000);
    return new SignJWT({ sid: claims.sessionId })
      .setProtectedHeader({ alg: ALG, kid: this.current.kid, typ: 'JWT' })
      .setSubject(claims.userId)
      .setIssuer(ACCESS_TOKEN_ISSUER)
      .setAudience(ACCESS_TOKEN_AUDIENCE)
      .setIssuedAt(iat)
      .setExpirationTime(iat + ACCESS_TOKEN_TTL_SECONDS)
      .setJti(ulid(now))
      .sign(this.current.secret);
  }

  /** Verifies signature (HS256 only, so `alg: none` and algorithm confusion fail), expiry, iss, aud. */
  async verify(token: string): Promise<AccessClaims> {
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(
        token,
        (header) => {
          const key = header.kid ? this.keys.get(header.kid) : undefined;
          if (!key) throw new AccessTokenError('unknown key id');
          return key.secret;
        },
        {
          algorithms: [ALG],
          issuer: ACCESS_TOKEN_ISSUER,
          audience: ACCESS_TOKEN_AUDIENCE,
          requiredClaims: ['sub', 'sid', 'jti', 'iat', 'exp'],
          clockTolerance: 5,
        },
      ));
    } catch (err) {
      if (err instanceof AccessTokenError) throw err;
      if (err instanceof joseErrors.JOSEError) throw new AccessTokenError(err.code, { cause: err });
      throw new AccessTokenError('invalid token', { cause: err });
    }
    const sid = payload['sid'];
    if (typeof payload.sub !== 'string' || typeof sid !== 'string') {
      throw new AccessTokenError('malformed claims');
    }
    return { userId: payload.sub, sessionId: sid };
  }
}
