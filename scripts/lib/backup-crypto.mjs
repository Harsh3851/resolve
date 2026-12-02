/*
 * Encryption of backup files (scripts/backup.mjs, scripts/restore.mjs; docs/DEPLOY.md section 8).
 *
 * Node's built-in crypto (OpenSSL): AES-256-GCM, so a modified or truncated file fails to decrypt
 * instead of restoring garbage (the `openssl enc` CLI has no authenticated mode). The key is
 * derived from BACKUP_PASSPHRASE with scrypt (N=2^17, r=8, p=1) and a random salt per file.
 *
 * File format (version 1):
 *   "RSBACKUP1\n" (10 bytes) | salt (16) | iv (12) | ciphertext | GCM tag (16)
 *
 * Decrypting with another tool: key = scrypt(passphrase, salt, 32, N=131072, r=8, p=1), then
 * AES-256-GCM with that iv over the ciphertext and the trailing 16-byte tag.
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { Transform } from 'node:stream';

export const MAGIC = Buffer.from('RSBACKUP1\n', 'latin1');
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + SALT_BYTES + IV_BYTES;
const SCRYPT = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
export const MIN_PASSPHRASE_LENGTH = 20;

export class BackupCryptoError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BackupCryptoError';
  }
}

/** The passphrase from the environment; refuses a missing or short one. */
export function passphraseFrom(env) {
  const value = env.BACKUP_PASSPHRASE ?? '';
  if (value.length < MIN_PASSPHRASE_LENGTH) {
    throw new BackupCryptoError(
      `BACKUP_PASSPHRASE must be set and at least ${String(MIN_PASSPHRASE_LENGTH)} characters (keep it in your password manager)`,
    );
  }
  return value;
}

function deriveKey(passphrase, salt) {
  return new Promise((resolve, reject) => {
    scrypt(passphrase, salt, 32, SCRYPT, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

/** A Transform that encrypts its input into the format above. */
export async function encryptStream(passphrase) {
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', await deriveKey(passphrase, salt), iv);
  let headerSent = false;
  return new Transform({
    transform(chunk, _enc, cb) {
      if (!headerSent) {
        this.push(Buffer.concat([MAGIC, salt, iv]));
        headerSent = true;
      }
      cb(null, cipher.update(chunk));
    },
    flush(cb) {
      if (!headerSent) this.push(Buffer.concat([MAGIC, salt, iv]));
      const rest = cipher.final();
      this.push(Buffer.concat([rest, cipher.getAuthTag()]));
      cb();
    },
  });
}

/**
 * A Transform that decrypts the format above. Plaintext is emitted as it streams; the GCM tag is
 * checked at the end, and a mismatch (wrong passphrase, modified or truncated file) errors the
 * stream. Callers must treat output as untrusted until the stream finished without error.
 */
export function decryptStream(passphrase) {
  let header = Buffer.alloc(0);
  let decipher;
  let pendingKey;
  // The last TAG_BYTES seen so far may be the tag: always hold them back.
  let held = Buffer.alloc(0);
  return new Transform({
    transform(chunk, _enc, cb) {
      const run = async () => {
        let data = chunk;
        if (!decipher) {
          header = Buffer.concat([header, data]);
          if (header.length < HEADER_BYTES) return;
          if (!header.subarray(0, MAGIC.length).equals(MAGIC)) {
            throw new BackupCryptoError('not a Resolve backup file (bad header)');
          }
          const salt = header.subarray(MAGIC.length, MAGIC.length + SALT_BYTES);
          const iv = header.subarray(MAGIC.length + SALT_BYTES, HEADER_BYTES);
          pendingKey ??= deriveKey(passphrase, salt);
          decipher = createDecipheriv('aes-256-gcm', await pendingKey, iv);
          data = header.subarray(HEADER_BYTES);
        }
        const all = Buffer.concat([held, data]);
        const cut = Math.max(0, all.length - TAG_BYTES);
        held = all.subarray(cut);
        if (cut > 0) this.push(decipher.update(all.subarray(0, cut)));
      };
      run().then(
        () => cb(),
        (err) => cb(err),
      );
    },
    flush(cb) {
      try {
        if (!decipher || held.length < TAG_BYTES) {
          throw new BackupCryptoError('backup file is truncated');
        }
        decipher.setAuthTag(held);
        this.push(decipher.final());
        cb();
      } catch (err) {
        cb(
          err instanceof BackupCryptoError
            ? err
            : new BackupCryptoError(
                'backup file failed authentication (wrong BACKUP_PASSPHRASE, or the file was modified)',
              ),
        );
      }
    },
  });
}
