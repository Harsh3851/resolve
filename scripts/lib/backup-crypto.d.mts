import type { Transform } from 'node:stream';

/** Types of backup-crypto.mjs (used by the API's unit tests). */
export declare const MAGIC: Buffer;
export declare const MIN_PASSPHRASE_LENGTH: number;
export declare class BackupCryptoError extends Error {}
export declare function passphraseFrom(env: Record<string, string | undefined>): string;
export declare function encryptStream(passphrase: string): Promise<Transform>;
export declare function decryptStream(passphrase: string): Transform;
