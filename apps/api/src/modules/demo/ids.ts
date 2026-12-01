import { createHash } from 'node:crypto';
import mongoose from 'mongoose';

/**
 * Deterministic ObjectId for a seeded document: the first 4 bytes are the document's creation
 * time (as in a real ObjectId, so `_id` order still follows time) and the other 8 come from
 * SHA-256(session, kind, key). Re-running the seed of the same session produces the same ids,
 * which is what makes seeding idempotent (duplicates are skipped on the unique `_id`).
 */
export function seededObjectId(
  sessionId: string,
  kind: string,
  key: string,
  at: Date,
): mongoose.Types.ObjectId {
  const bytes = Buffer.alloc(12);
  bytes.writeUInt32BE(Math.max(0, Math.floor(at.getTime() / 1000)) >>> 0, 0);
  createHash('sha256')
    .update(`${sessionId}\u0000${kind}\u0000${key}`)
    .digest()
    .copy(bytes, 4, 0, 8);
  return new mongoose.Types.ObjectId(bytes);
}

/** A deterministic hex token (reply tokens, Message-IDs, nonces) for a seeded document. */
export function seededToken(sessionId: string, kind: string, key: string, length = 24): string {
  return createHash('sha256')
    .update(`${sessionId}\u0000${kind}\u0000${key}`)
    .digest('hex')
    .slice(0, length);
}
