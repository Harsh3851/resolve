import argon2 from 'argon2';
import { Semaphore } from './semaphore.js';

/**
 * argon2id parameters (OWASP minimum profile): 19 MiB, 2 passes, 1 lane. Two concurrent
 * hashes cap argon2 memory at ~38 MiB, inside the 512 MB production budget (Render free).
 */
export interface Argon2Params {
  memoryCost: number;
  timeCost: number;
  parallelism: number;
}
export const DEFAULT_ARGON2: Argon2Params = { memoryCost: 19_456, timeCost: 2, parallelism: 1 };
export const ARGON2_CONCURRENCY = 2;
/** Waiters beyond the running hashes, and their deadline; excess callers get 503 (review M5). */
export const ARGON2_MAX_QUEUE = 32;
export const ARGON2_MAX_WAIT_MS = 5_000;

export interface VerifyResult {
  ok: boolean;
  /** The stored hash uses outdated parameters and should be replaced after a successful login. */
  needsRehash: boolean;
}

export class PasswordHasher {
  private readonly gate: Semaphore;
  private dummy: Promise<string> | undefined;

  constructor(
    private readonly params: Argon2Params = DEFAULT_ARGON2,
    concurrency = ARGON2_CONCURRENCY,
    queue: { maxQueue?: number; maxWaitMs?: number } = {},
  ) {
    this.gate = new Semaphore(concurrency, {
      maxQueue: queue.maxQueue ?? ARGON2_MAX_QUEUE,
      maxWaitMs: queue.maxWaitMs ?? ARGON2_MAX_WAIT_MS,
    });
  }

  /** Passwords are NFC-normalised before hashing, so composed/decomposed input matches (L8). */
  hash(password: string): Promise<string> {
    const normalised = password.normalize('NFC');
    return this.gate.run(() => argon2.hash(normalised, { type: argon2.argon2id, ...this.params }));
  }

  async verify(hash: string, password: string): Promise<VerifyResult> {
    const check = (candidate: string) =>
      this.gate.run(async () => {
        try {
          return await argon2.verify(hash, candidate);
        } catch {
          return false; // malformed stored hash: deny, never throw to the caller
        }
      });
    const normalised = password.normalize('NFC');
    if (await check(normalised)) {
      return { ok: true, needsRehash: argon2.needsRehash(hash, this.params) };
    }
    // Hashes stored before normalisation: accept the raw form once and ask for a rehash.
    if (normalised !== password && (await check(password))) return { ok: true, needsRehash: true };
    return { ok: false, needsRehash: false };
  }

  /**
   * Burns the same work as a real verification for an unknown account, so response timing
   * does not reveal whether an email is registered.
   */
  async verifyDummy(password: string): Promise<void> {
    this.dummy ??= this.hash('resolve-dummy-password-for-timing');
    await this.verify(await this.dummy, password);
  }
}
