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
  private dummy: Promise<string>;

  constructor(
    private readonly params: Argon2Params = DEFAULT_ARGON2,
    concurrency = ARGON2_CONCURRENCY,
    queue: { maxQueue?: number; maxWaitMs?: number } = {},
  ) {
    this.gate = new Semaphore(concurrency, {
      maxQueue: queue.maxQueue ?? ARGON2_MAX_QUEUE,
      maxWaitMs: queue.maxWaitMs ?? ARGON2_MAX_WAIT_MS,
    });
    this.dummy = this.makeDummy();
  }

  /**
   * The dummy hash for unknown accounts is computed eagerly at construction (boot), OUTSIDE
   * the bounded queue, and a failure is never cached: otherwise one saturated moment would
   * make every later unknown-email login fail differently from a known one (re-review RH1).
   */
  private makeDummy(): Promise<string> {
    const p = argon2.hash('resolve-dummy-password-for-timing', {
      type: argon2.argon2id,
      ...this.params,
    });
    p.catch(() => {
      this.dummy = this.makeDummy();
    });
    return p;
  }

  /** Passwords are NFC-normalised before hashing and verification (L8). */
  hash(password: string): Promise<string> {
    const normalised = password.normalize('NFC');
    return this.gate.run(() => argon2.hash(normalised, { type: argon2.argon2id, ...this.params }));
  }

  /**
   * Exactly one argon2 verification per call, through the bounded queue: a saturated queue
   * raises CapacityError (503) for known and unknown accounts alike.
   */
  async verify(hash: string, password: string): Promise<VerifyResult> {
    const normalised = password.normalize('NFC');
    const ok = await this.gate.run(async () => {
      try {
        return await argon2.verify(hash, normalised);
      } catch {
        return false; // malformed stored hash: deny, never throw to the caller
      }
    });
    return { ok, needsRehash: ok && argon2.needsRehash(hash, this.params) };
  }

  /**
   * Burns the same work as a real verification for an unknown account (same queue, same single
   * argon2 verify), so neither timing nor overload behaviour reveals whether an email exists.
   */
  async verifyDummy(password: string): Promise<void> {
    let dummy: string;
    try {
      dummy = await this.dummy;
    } catch {
      dummy = await this.dummy; // replaced by makeDummy() after a failure
    }
    await this.verify(dummy, password);
  }
}
