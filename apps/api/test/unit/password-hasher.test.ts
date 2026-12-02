import argon2 from 'argon2';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PasswordHasher } from '../../src/infra/security/passwords.js';

/*
 * Release-candidate CI aborted integration workers with "terminate called after throwing an
 * instance of 'Napi::Error'": every PasswordHasher started its timing dummy hash in the
 * constructor and nobody awaited it, so a test file ending (worker torn down) with hashes still
 * running crashed the process in the addon's completion callback. Reproduced outside vitest: a
 * worker thread that builds 8 hashers and is terminated aborts every time before the fix and
 * never after it. These tests pin the contract: no native work at construction, one shared
 * dummy hash, failures never cached, and drain() waits for every running hash.
 */
const FAST = { memoryCost: 1024, timeCost: 1, parallelism: 1 };

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PasswordHasher native work lifecycle', () => {
  it('starts no argon2 work when constructed', async () => {
    const spy = vi.spyOn(argon2, 'hash');
    const hashers = Array.from({ length: 5 }, () => new PasswordHasher(FAST));
    expect(spy).not.toHaveBeenCalled();
    // Nothing to wait for.
    await Promise.all(hashers.map((h) => h.drain()));
    expect(spy).not.toHaveBeenCalled();
  });

  it('computes the dummy hash once, on warm-up, and shares it with unknown-account checks', async () => {
    const spy = vi.spyOn(argon2, 'hash');
    const h = new PasswordHasher(FAST);
    await h.warmUp();
    expect(spy).toHaveBeenCalledTimes(1);
    await Promise.all([h.verifyDummy('one'), h.verifyDummy('two'), h.warmUp()]);
    // verifyDummy runs a verification against the cached dummy, never a new dummy hash.
    const dummyHashes = spy.mock.calls.filter(
      ([plain]) => plain === 'resolve-dummy-password-for-timing',
    );
    expect(dummyHashes).toHaveLength(1);
  });

  it('creates the dummy on first use without a warm-up', async () => {
    const h = new PasswordHasher(FAST);
    await expect(h.verifyDummy('anything')).resolves.toBeUndefined();
  });

  it('never caches a failed dummy hash: the next caller starts a fresh one', async () => {
    const real = argon2.hash.bind(argon2);
    const spy = vi
      .spyOn(argon2, 'hash')
      .mockImplementationOnce(() => Promise.reject(new Error('allocation failed')));
    spy.mockImplementation(real);
    const h = new PasswordHasher(FAST);
    await expect(h.warmUp()).rejects.toThrow('allocation failed');
    await expect(h.warmUp()).resolves.toBeUndefined();
    await expect(h.verifyDummy('x')).resolves.toBeUndefined();
  });

  it('drain() waits for every running hash, verify and dummy, and leaves nothing unobserved', async () => {
    const h = new PasswordHasher(FAST, 4);
    const stored = await h.hash('a long passphrase');
    let settled = 0;
    const work = [
      h.hash('another passphrase'),
      h.verify(stored, 'a long passphrase'),
      h.warmUp(),
      h.verifyDummy('nope'),
    ].map((p) =>
      p.then(
        () => {
          settled++;
        },
        () => {
          settled++;
        },
      ),
    );
    // A dummy warm-up nobody awaits is still waited for.
    void h.warmUp();
    await h.drain();
    await Promise.all(work);
    expect(settled).toBe(4);
    await h.drain(); // idempotent when idle
  });

  it('keeps one verification per unknown-account check (timing parity with known accounts)', async () => {
    const h = new PasswordHasher(FAST);
    await h.warmUp();
    const verify = vi.spyOn(argon2, 'verify');
    await h.verifyDummy('wrong');
    expect(verify).toHaveBeenCalledTimes(1);
    const stored = await h.hash('known password');
    verify.mockClear();
    await h.verify(stored, 'wrong');
    expect(verify).toHaveBeenCalledTimes(1);
  });
});
