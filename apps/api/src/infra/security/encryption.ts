import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/*
 * AES-256-GCM for `*_enc` columns (ARCHITECTURE 3.1): `v1:<kid>:<iv>:<tag>:<ciphertext>`, all
 * base64url. Keys come from ENCRYPTION_KEYS (`kid:base64key,...`, 32-byte keys); the first is
 * used to encrypt, every listed key can decrypt, so rotation is "prepend a new key". The
 * associated data binds a ciphertext to its row and column, so it cannot be moved elsewhere.
 */

export class EncryptionUnavailableError extends Error {
  constructor() {
    super('ENCRYPTION_KEYS is not configured');
    this.name = 'EncryptionUnavailableError';
  }
}

export interface EncryptionKey {
  kid: string;
  key: Buffer;
}

/** Parses `kid:base64key[,kid:base64key...]`; throws on malformed entries (never echoes keys). */
export function parseEncryptionKeys(raw: string | undefined): EncryptionKey[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry, i) => {
      const sep = entry.indexOf(':');
      const kid = entry.slice(0, sep);
      const key = Buffer.from(entry.slice(sep + 1), 'base64');
      if (sep <= 0 || !/^[A-Za-z0-9_-]{1,16}$/.test(kid) || key.length !== 32) {
        throw new Error(`ENCRYPTION_KEYS entry ${String(i + 1)} must be kid:<base64 32-byte key>`);
      }
      return { kid, key };
    });
}

export class SecretBox {
  private readonly byKid: ReadonlyMap<string, Buffer>;

  constructor(private readonly keys: readonly EncryptionKey[]) {
    this.byKid = new Map(keys.map((k) => [k.kid, k.key]));
  }

  get available(): boolean {
    return this.keys.length > 0;
  }

  encrypt(plaintext: string, aad: string): string {
    const current = this.keys[0];
    if (!current) throw new EncryptionUnavailableError();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', current.key, iv);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return ['v1', current.kid, iv, tag, ct]
      .map((p) => (typeof p === 'string' ? p : p.toString('base64url')))
      .join(':');
  }

  decrypt(encoded: string, aad: string): string {
    const [version, kid, iv, tag, ct] = encoded.split(':');
    if (version !== 'v1' || !kid || !iv || !tag || ct === undefined) {
      throw new Error('unsupported ciphertext format');
    }
    const key = this.byKid.get(kid);
    if (!key) throw new Error(`unknown encryption key id ${kid}`);
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(ct, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  }
}
