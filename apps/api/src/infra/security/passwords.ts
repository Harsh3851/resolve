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
  /** The timing dummy hash, created once on first need (or by warmUp); null until then. */
  private dummy: Promise<string> | null = null;
  /** Every argon2 call still running (native work): `drain()` waits for them. */
  private readonly inFlight = new Set<Promise<unknown>>();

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

  /**
   * Native argon2 work is always observed and counted. Constructing a hasher starts nothing:
   * an argon2 promise left running when its JS environment is torn down (a worker thread
   * terminated, a test file finishing) makes the addon's completion callback throw a C++
   * `Napi::Error` that nothing can catch, and the process aborts (SIGABRT, release-candidate
   * CI). `drain()` lets shutdown wait for every running hash.
   */
  private track<T>(work: Promise<T>): Promise<T> {
    this.inFlight.add(work);
    const done = () => {
      this.inFlight.delete(work);
    };
    work.then(done, done);
    return work;
  }

  /**
   * The dummy hash for unknown accounts: one argon2 hash OUTSIDE the bounded queue, created
   * once and shared, and a failure is never cached (the next caller starts a new one): otherwise
   * one saturated moment would make every later unknown-email login fail differently from a
   * known one (re-review RH1). `warmUp()` computes it at boot, so the first unknown-email login
   * does not pay for it (timing safety); without a warm-up it is created on first use.
   */
  private dummyHash(): Promise<string> {
    if (this.dummy) return this.dummy;
    const p = this.track(
      argon2.hash('resolve-dummy-password-for-timing', { type: argon2.argon2id, ...this.params }),
    ).catch((err: unknown) => {
      if (this.dummy === p) this.dummy = null;
      throw err;
    });
    this.dummy = p;
    return p;
  }

  /** Computes the timing dummy hash now (API start-up, before listening). */
  async warmUp(): Promise<void> {
    await this.dummyHash();
  }

  /** Resolves once no argon2 work started by this hasher is running (shutdown, test teardown). */
  async drain(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  /** Passwords are NFC-normalised before hashing and verification (L8). */
  hash(password: string): Promise<string> {
    const normalised = password.normalize('NFC');
    return this.gate.run(() =>
      this.track(argon2.hash(normalised, { type: argon2.argon2id, ...this.params })),
    );
  }

  /**
   * Exactly one argon2 verification per call, through the bounded queue: a saturated queue
   * raises CapacityError (503) for known and unknown accounts alike.
   */
  async verify(hash: string, password: string): Promise<VerifyResult> {
    const normalised = password.normalize('NFC');
    const ok = await this.gate.run(async () => {
      try {
        return await this.track(argon2.verify(hash, normalised));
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
      dummy = await this.dummyHash();
    } catch {
      dummy = await this.dummyHash(); // a failed dummy is dropped; this starts a fresh one
    }
    await this.verify(dummy, password);
  }
}
