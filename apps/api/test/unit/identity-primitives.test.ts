import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, DummyDriver } from 'kysely';
import { describe, expect, it } from 'vitest';
import { BackgroundTasks } from '../../src/infra/background.js';
import { ulid } from '../../src/infra/ids.js';
import { MailDeliveryError, OutboxMailer, SmtpMailer } from '../../src/infra/mail/mailer.js';
import { inertName, linkWithToken, mailTemplates } from '../../src/infra/mail/templates.js';
import type { SystemEvent } from '../../src/infra/mongo/system-events.js';
import { AppendOnlyPlugin, AUDIT_RETENTION_REASON } from '../../src/infra/mysql/append-only.js';
import { GuardedMailer, MailQuotaError } from '../../src/infra/mail/guarded-mailer.js';
import { MemoryQuotaStore } from '../../src/infra/quota/quota-store.js';
import { errorHandler } from '../../src/http/middleware/error-handler.js';
import { createRateLimiter } from '../../src/http/middleware/rate-limit.js';
import { DEFAULT_AUTH_LIMITS, scaleAuthLimits } from '../../src/http/middleware/auth-limits.js';
import express from 'express';
import request from 'supertest';
import { networkPrefix } from '../../src/infra/security/ip-prefix.js';
import { PasswordHasher } from '../../src/infra/security/passwords.js';
import { CapacityError, Semaphore } from '../../src/infra/security/semaphore.js';
import { hmacSha256, randomToken, safeEqual, sha256 } from '../../src/infra/security/tokens.js';
import { runAsSystem, TenantScopeError } from '../../src/infra/tenancy/context.js';
import { TtlCache } from '../../src/infra/ttl-cache.js';
import { AccessTokenError, AccessTokens } from '../../src/modules/auth/access-tokens.js';
import { IdentityCache } from '../../src/modules/auth/identity-cache.js';
import { readCookies } from '../../src/modules/auth/session-cookies.js';
import { streamOpensPerMinute } from '../../src/modules/realtime/router.js';
import { slugify } from '../../src/modules/workspaces/service.js';
import { silentLogger } from '../helpers/test-app.js';
import type { Request } from 'express';

describe('ulid', () => {
  it('is 26 Crockford characters, time-ordered and strictly monotonic within a millisecond', () => {
    const now = Date.now();
    const ids = Array.from({ length: 1000 }, () => ulid(now));
    for (const id of ids) expect(id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(1000);
    expect(ulid(now + 1) > (ids.at(-1) ?? '')).toBe(true);
  });
});

describe('tokens', () => {
  it('random tokens are 256-bit base64url and hashes are 32 bytes', () => {
    expect(randomToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken()).not.toBe(randomToken());
    expect(sha256('x')).toHaveLength(32);
  });

  it('safeEqual compares in constant time regardless of length', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(hmacSha256('k', 'family-a')).not.toBe(hmacSha256('k', 'family-b'));
  });
});

describe('networkPrefix (refresh grace binding)', () => {
  it('uses /24 for IPv4 and /56 for IPv6, treating IPv4-mapped IPv6 as IPv4', () => {
    expect(networkPrefix('203.0.113.7')).toBe(networkPrefix('203.0.113.250'));
    expect(networkPrefix('203.0.113.7')).not.toBe(networkPrefix('203.0.114.7'));
    expect(networkPrefix('::ffff:203.0.113.7')).toBe(networkPrefix('203.0.113.9'));
    expect(networkPrefix('2001:db8:aa:bb00::1')).toBe(networkPrefix('2001:db8:aa:bbff:1:2:3:4'));
    expect(networkPrefix('2001:db8:aa:bb00::1')).not.toBe(networkPrefix('2001:db8:aa:cc00::1'));
    expect(networkPrefix('2001:db8::1')).toBe(networkPrefix('2001:0db8:0000:0000::9'));
    expect(networkPrefix(null)).toBe('');
  });
});

describe('access tokens', () => {
  it('round-trips, verifies with the previous key during rotation, and rejects others', async () => {
    const old = new AccessTokens('old-secret-old-secret-old-secret-00');
    const current = new AccessTokens(
      'new-secret-new-secret-new-secret-00',
      'old-secret-old-secret-old-secret-00',
    );
    const t = await old.sign({ userId: 'U', sessionId: 'S' });
    await expect(current.verify(t)).resolves.toEqual({ userId: 'U', sessionId: 'S' });
    const fresh = await current.sign({ userId: 'U2', sessionId: 'S2' });
    await expect(old.verify(fresh)).rejects.toBeInstanceOf(AccessTokenError);
    const expired = await current.sign({ userId: 'U', sessionId: 'S' }, Date.now() - 16 * 60_000);
    await expect(current.verify(expired)).rejects.toBeInstanceOf(AccessTokenError);
  });
});

describe('cookie parsing', () => {
  const req = (cookie?: string) =>
    ({ headers: cookie === undefined ? {} : { cookie } }) as unknown as Request;
  it('parses pairs, decodes values, keeps the first duplicate and ignores prototype keys', () => {
    expect(readCookies(req())).toEqual({});
    const c = readCookies(req('a=1; b=%7Bx%7D; a=2; __proto__=evil; bad; c="q"'));
    expect(c['a']).toBe('1');
    expect(c['b']).toBe('{x}');
    expect(c['c']).toBe('q');
    expect(Object.getPrototypeOf(c)).toBeNull();
    expect(({} as Record<string, unknown>)['evil']).toBeUndefined();
  });
});

describe('slugify', () => {
  it('produces ASCII slugs and pads short names', () => {
    expect(slugify('Acme Support')).toBe('acme-support');
    expect(slugify('Café Ünïcode!!')).toBe('cafe-unicode');
    expect(slugify('日本')).toBe('workspace');
    expect(slugify('ab')).toBe('workspace-ab');
    expect(slugify('x'.repeat(80)).length).toBeLessThanOrEqual(40);
  });
});

describe('Semaphore and TtlCache', () => {
  it('bounds concurrency', async () => {
    const s = new Semaphore(2);
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 6 }, () =>
        s.run(async () => {
          active++;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 5));
          active--;
        }),
      ),
    );
    expect(peak).toBe(2);
    expect(s.inFlight).toBe(0);
  });

  it('expires entries and caps its size', () => {
    let now = 0;
    const c = new TtlCache<number>(100, 2, () => now);
    c.set('a', 1);
    c.set('b', 2);
    c.set('c', 3);
    expect(c.get('a')).toBeUndefined();
    expect(c.get('c')).toBe(3);
    now = 150;
    expect(c.get('c')).toBeUndefined();
  });
});

describe('IdentityCache eviction by system events', () => {
  it('evicts exactly the affected entries', () => {
    const cache = new IdentityCache();
    cache.memberships.set('W1:U1', { role: 'admin' });
    cache.memberships.set('W1:U2', { role: 'agent' });
    cache.memberships.set('W2:U1', { role: 'owner' });
    cache.sessions.set('F1', { userId: 'U1', active: true });
    cache.users.set('U1', { disabled: false, emailVerified: true });
    cache.apiKeys.set('h1', { keyId: 'K1', workspaceId: 'W1', scopes: [] });
    const apply = (e: SystemEvent) => {
      cache.apply(e);
    };
    apply({ type: 'membership.changed', workspaceId: 'W1', userId: 'U1' });
    expect(cache.memberships.get('W1:U1')).toBeUndefined();
    expect(cache.memberships.get('W2:U1')).toBeDefined();
    apply({ type: 'workspace.deleted', workspaceId: 'W1' });
    expect(cache.memberships.get('W1:U2')).toBeUndefined();
    expect(cache.apiKeys.get('h1')).toBeUndefined();
    apply({ type: 'user.disabled', userId: 'U1' });
    expect(cache.users.get('U1')).toBeUndefined();
    expect(cache.sessions.get('F1')).toBeUndefined();
    expect(cache.memberships.get('W2:U1')).toBeUndefined();
  });
});

describe('PasswordHasher', () => {
  it('hashes with argon2id, verifies, flags outdated parameters and never throws on garbage', async () => {
    const weak = new PasswordHasher({ memoryCost: 1024, timeCost: 1, parallelism: 1 });
    const strong = new PasswordHasher({ memoryCost: 2048, timeCost: 2, parallelism: 1 });
    const hash = await weak.hash('a long passphrase');
    expect(hash).toMatch(/^\$argon2id\$/);
    expect(await weak.verify(hash, 'a long passphrase')).toEqual({ ok: true, needsRehash: false });
    expect(await strong.verify(hash, 'a long passphrase')).toEqual({ ok: true, needsRehash: true });
    expect(await weak.verify(hash, 'wrong')).toEqual({ ok: false, needsRehash: false });
    expect(await weak.verify('not-a-hash', 'x')).toEqual({ ok: false, needsRehash: false });
    await expect(weak.verifyDummy('x')).resolves.toBeUndefined();
  });
});

describe('mailers', () => {
  it('the outbox transport appends JSON lines with the message and the token link', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'resolve-mail-'));
    try {
      const m = new OutboxMailer(join(dir, 'nested', 'out.jsonl'), 'Resolve <x@y>', silentLogger);
      const link = linkWithToken('https://app.example.com', '/invite', 'T0K3N');
      expect(link).toBe('https://app.example.com/invite#token=T0K3N');
      await m.send(mailTemplates.invite('a@example.com', 'Acme <b>', 'Asha', 'agent', link));
      const [line] = readFileSync(m.path, 'utf8').trim().split('\n');
      const msg = JSON.parse(line ?? '{}') as {
        to: string;
        html: string;
        text: string;
        tag: string;
      };
      expect(msg).toMatchObject({ to: 'a@example.com', tag: 'invite' });
      expect(msg.text).toContain(link);
      expect(msg.html).toContain('Acme &#60;b&#62;');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the SMTP transport rejects with MailDeliveryError when the server is unreachable', async () => {
    const m = new SmtpMailer(
      { transport: 'smtp', from: 'a@b.c', host: '127.0.0.1', port: 1, secure: false },
      silentLogger,
    );
    await expect(
      m.send(mailTemplates.verifyEmail('a@example.com', 'https://x/#token=y')),
    ).rejects.toBeInstanceOf(MailDeliveryError);
  });
});

describe('BackgroundTasks', () => {
  it('runs detached work, logs failures and drains', async () => {
    const bg = new BackgroundTasks(silentLogger);
    let done = false;
    bg.run('ok', async () => {
      await new Promise((r) => setTimeout(r, 5));
      done = true;
    });
    bg.run('fails', () => Promise.reject(new Error('boom')));
    await bg.drain();
    expect(done).toBe(true);
  });
});

describe('AppendOnlyPlugin', () => {
  const db = new Kysely<{ audit_logs: { id: string }; users: { id: string } }>({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (k) => new MysqlIntrospector(k),
      createQueryCompiler: () => new MysqlQueryCompiler(),
    },
    plugins: [new AppendOnlyPlugin()],
  });

  it('rejects UPDATE and DELETE on the audit log outside the system scope, allows insert/select', () => {
    expect(() => db.updateTable('audit_logs').set({ id: 'x' }).compile()).toThrow(TenantScopeError);
    expect(() => db.deleteFrom('audit_logs').compile()).toThrow(TenantScopeError);
    expect(() => db.insertInto('audit_logs').values({ id: 'x' }).compile()).not.toThrow();
    expect(() => db.selectFrom('audit_logs').selectAll().compile()).not.toThrow();
    expect(() => db.updateTable('users').set({ id: 'x' }).compile()).not.toThrow();
    expect(() =>
      runAsSystem(AUDIT_RETENTION_REASON, () => db.deleteFrom('audit_logs').compile()),
    ).not.toThrow();
  });
});

describe('review fixes (Phase 2): primitives', () => {
  it('GuardedMailer caps per recipient and keeps a reserve for verify/reset mail (H1)', async () => {
    const sent: string[] = [];
    const inner = {
      send: (m: { tag: string }) => {
        sent.push(m.tag);
        return Promise.resolve();
      },
    };
    const store = new MemoryQuotaStore();
    const mailer = new GuardedMailer(
      inner,
      store,
      { perRecipientHour: 2, perRecipientDay: 10, dailyBudget: 4, priorityReserve: 2 },
      silentLogger,
    );
    const msg = (to: string, tag: 'invite' | 'reset_password') => ({
      to,
      tag,
      subject: 's',
      text: 't',
      html: 'h',
    });
    await mailer.send(msg('a@example.com', 'invite'));
    await mailer.send(msg('A@Example.com ', 'invite')); // same recipient after canonicalising
    // Notices are capped per recipient (2/h here)...
    await expect(mailer.send(msg('a@example.com', 'invite'))).rejects.toMatchObject({
      quota: 'recipient',
    });
    // ...but cannot consume the recipient's own reset capacity (separate class, RM1).
    await mailer.send(msg('a@example.com', 'reset_password'));
    // Notices may use only budget - reserve = 2 of the daily budget of 4.
    await expect(mailer.send(msg('b@example.com', 'invite'))).rejects.toMatchObject({
      quota: 'budget',
    });
    // Reset mail still has the reserve; refused sends consumed nothing.
    await mailer.send(msg('c@example.com', 'reset_password'));
    await expect(mailer.send(msg('d@example.com', 'reset_password'))).rejects.toBeInstanceOf(
      MailQuotaError,
    );
    expect(sent).toEqual(['invite', 'invite', 'reset_password', 'reset_password']);
  });

  it('GuardedMailer refunds every unit when the transport fails', async () => {
    const store = new MemoryQuotaStore();
    let fail = true;
    const mailer = new GuardedMailer(
      {
        send: () => (fail ? Promise.reject(new Error('smtp down')) : Promise.resolve()),
      },
      store,
      { perRecipientHour: 1, perRecipientDay: 1, dailyBudget: 2, priorityReserve: 1 },
      silentLogger,
    );
    const m = { to: 'x@example.com', tag: 'invite' as const, subject: 's', text: 't', html: 'h' };
    await expect(mailer.send(m)).rejects.toThrow('smtp down');
    fail = false;
    await expect(mailer.send(m)).resolves.toBeUndefined(); // capacity was refunded
  });

  it('QuotaStore.reserve never exceeds the limit (memory store)', async () => {
    const store = new MemoryQuotaStore();
    const results = await Promise.all(
      Array.from({ length: 50 }, () => store.reserve('k', 60_000, 7)),
    );
    expect(results.filter(Boolean)).toHaveLength(7);
    await store.refund('k', 60_000);
    expect(await store.reserve('k', 60_000, 7)).toBe(true);
    expect(await store.reserve('k', 60_000, 7)).toBe(false);
  });

  it('PasswordHasher: a saturated moment never poisons unknown-account checks (RH1)', async () => {
    const h = new PasswordHasher({ memoryCost: 1024, timeCost: 1, parallelism: 1 }, 1, {
      maxQueue: 0,
    });
    const stored = await h.hash('a long passphrase');
    // Saturate: one running, everything else refused at once, known and unknown alike.
    const burst = await Promise.allSettled([
      h.verify(stored, 'wrong one'),
      h.verifyDummy('wrong two'),
      h.verify(stored, 'wrong three'),
      h.verifyDummy('wrong four'),
    ]);
    const refused = burst.filter((r) => r.status === 'rejected');
    expect(refused.length).toBeGreaterThan(0);
    for (const r of refused) expect(r.reason).toBeInstanceOf(CapacityError);
    // Idle again: both paths behave identically (no cached failure).
    await expect(h.verifyDummy('anything')).resolves.toBeUndefined();
    expect((await h.verify(stored, 'nope')).ok).toBe(false);
  });

  it('scaleAuthLimits multiplies limits and keeps windows (test-only switch)', () => {
    const scaled = scaleAuthLimits(DEFAULT_AUTH_LIMITS, 10);
    expect(scaled.loginPerIpEmail).toEqual({ windowMs: 15 * 60_000, limit: 100 });
    expect(scaleAuthLimits(DEFAULT_AUTH_LIMITS, 1)).toBe(DEFAULT_AUTH_LIMITS);
  });

  it('the stream-open allowance is 30 a minute and follows the test-only scale', () => {
    expect(streamOpensPerMinute(1)).toBe(30);
    expect(streamOpensPerMinute(50)).toBe(1_500);
    expect(streamOpensPerMinute(0.001)).toBe(1);
  });

  it('mysql2 pool queue overflow becomes 503 with Retry-After (RL4)', async () => {
    const app = express();
    app.use((req, _res, next) => {
      req.log = silentLogger;
      next();
    });
    app.get('/pool', () => {
      throw new Error('Queue limit reached.');
    });
    app.use(errorHandler);
    const res = await request(app).get('/pool');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('2');
  });

  it('inertName defangs links and caps length (H1)', () => {
    expect(inertName('Visit http://evil.example/login now')).toBe(
      'Visit http[:]//evil[.]example/login now',
    );
    expect(inertName('www.evil.example')).toBe('www[.]evil[.]example');
    expect(inertName('mail me@evil.example')).toBe('mail me[at]evil[.]example');
    expect(inertName('Acme Inc.')).toBe('Acme Inc.');
    expect(inertName('x'.repeat(100))).toHaveLength(60);
  });

  it('Semaphore fails fast when its queue is full or a wait times out (M5)', async () => {
    const s = new Semaphore(1, { maxQueue: 1, maxWaitMs: 50 });
    let release: () => void = () => undefined;
    const holder = s.run(() => new Promise<void>((r) => (release = r)));
    const waiter = s.run(() => Promise.resolve('ran'));
    await expect(s.run(() => Promise.resolve('x'))).rejects.toBeInstanceOf(CapacityError);
    await expect(waiter).rejects.toBeInstanceOf(CapacityError); // timed out after 50 ms
    release();
    await holder;
    await expect(s.run(() => Promise.resolve('ok'))).resolves.toBe('ok');
    expect(s.queued).toBe(0);
  });

  it('CapacityError becomes 503 with Retry-After (M5)', async () => {
    const app = express();
    app.use((req, _res, next) => {
      req.log = silentLogger;
      next();
    });
    app.get('/busy', () => {
      throw new CapacityError('full', 7);
    });
    app.use(errorHandler);
    const res = await request(app).get('/busy');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('7');
    expect((res.body as { error: { code: string } }).error.code).toBe('SERVICE_UNAVAILABLE');
  });

  it('PasswordHasher accepts composed and decomposed spellings (L8)', async () => {
    const h = new PasswordHasher({ memoryCost: 1024, timeCost: 1, parallelism: 1 });
    const hash = await h.hash('café passphrase');
    expect((await h.verify(hash, 'café passphrase')).ok).toBe(true);
  });
});

describe('AppendOnlyPlugin hardening (M6)', () => {
  const db = new Kysely<{ audit_logs: { id: string } }>({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (k) => new MysqlIntrospector(k),
      createQueryCompiler: () => new MysqlQueryCompiler(),
    },
    plugins: [new AppendOnlyPlugin()],
  });

  it('rejects REPLACE, upserts and INSERT IGNORE in every scope', () => {
    const attempts = [
      () => db.replaceInto('audit_logs').values({ id: 'x' }).compile(),
      () =>
        db.insertInto('audit_logs').values({ id: 'x' }).onDuplicateKeyUpdate({ id: 'y' }).compile(),
      () => db.insertInto('audit_logs').ignore().values({ id: 'x' }).compile(),
    ];
    for (const a of attempts) {
      expect(a).toThrow(TenantScopeError);
      expect(() => runAsSystem('audit retention', a)).toThrow(TenantScopeError);
    }
  });

  it('allows UPDATE/DELETE only under the dedicated audit-retention system reason', () => {
    const del = () => db.deleteFrom('audit_logs').compile();
    expect(() => runAsSystem('some other maintenance', del)).toThrow(TenantScopeError);
    expect(() => runAsSystem(AUDIT_RETENTION_REASON, del)).not.toThrow();
  });
});

describe('FC-L1: lockout counting around overload', () => {
  it('counts a 503 raised after the password check, but not a pre-check saturation 503', async () => {
    const app = express();
    app.use((req, _res, next) => {
      req.log = silentLogger;
      next();
    });
    const limiter = createRateLimiter({
      name: 'fc-l1',
      windowMs: 60_000,
      limit: 2,
      skipSuccessfulRequests: true,
    });
    app.get('/pre', limiter, (_req, res) => {
      res.status(503).end();
    });
    app.get('/post', limiter, (_req, res) => {
      (res.locals as { credentialChecked?: boolean }).credentialChecked = true;
      res.status(503).end();
    });
    app.use(errorHandler);
    for (let n = 0; n < 5; n++) expect((await request(app).get('/pre')).status).toBe(503);
    expect((await request(app).get('/post')).status).toBe(503);
    expect((await request(app).get('/post')).status).toBe(503);
    expect((await request(app).get('/post')).status).toBe(429);
  });
});
