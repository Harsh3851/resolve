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
  ) {
    this.gate = new Semaphore(concurrency);
  }

  hash(password: string): Promise<string> {
    return this.gate.run(() => argon2.hash(password, { type: argon2.argon2id, ...this.params }));
  }

  async verify(hash: string, password: string): Promise<VerifyResult> {
    const ok = await this.gate.run(async () => {
      try {
        return await argon2.verify(hash, password);
      } catch {
        return false; // malformed stored hash: deny, never throw to the caller
      }
    });
    return { ok, needsRehash: ok && argon2.needsRehash(hash, this.params) };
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
