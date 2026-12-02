import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import pino from 'pino';
import PostalMime from 'postal-mime';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  GMAIL_SEND_SCOPE,
  GmailApiMailer,
  isConnectPhaseError,
  parseRetryAfter,
  type GmailApiOptions,
} from '../../src/infra/mail/gmail-api.js';
import {
  createMailer,
  FailoverMailer,
  isPermanentMailFailure,
  LOOP_HEADER,
  MailTransportError,
  type MailMessage,
} from '../../src/infra/mail/mailer.js';
import { silentLogger } from '../helpers/test-app.js';

/*
 * Gmail API transport (ADR-0020) against a local stub of Google's token and send endpoints:
 * success, token caching and refresh on 401, 429/5xx retries, permanent 4xx, timeouts, auth
 * failures, and fidelity of the raw RFC 822 message (threading, Reply-To, loop marker).
 */

const CLIENT_SECRET = 'stub-client-secret-DO-NOT-LOG';
const REFRESH_TOKEN = '1//stub-refresh-token-DO-NOT-LOG';

interface Recorded {
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
}
type Reply = (req: Recorded, res: ServerResponse) => void;

const json = (res: ServerResponse, status: number, body: unknown, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};
const tokenOk =
  (token: string, expiresIn = 3_599): Reply =>
  (_req, res) => {
    json(res, 200, {
      access_token: token,
      expires_in: expiresIn,
      scope: GMAIL_SEND_SCOPE,
      token_type: 'Bearer',
    });
  };
const sendOk: Reply = (_req, res) => {
  json(res, 200, { id: '18c0ffee', threadId: '18c0ffee', labelIds: ['SENT'] });
};

let server: Server;
let base = '';
const recorded: Recorded[] = [];
const script: { token: Reply[]; send: Reply[] } = { token: [], send: [] };
const fallbackReply: Record<'token' | 'send', Reply> = {
  token: tokenOk('at-default'),
  send: sendOk,
};

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const rec = {
        path: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
      };
      recorded.push(rec);
      const which = rec.path === '/token' ? 'token' : 'send';
      if (which === 'send' && rec.path !== '/gmail/v1/users/me/messages/send') {
        json(res, 404, { error: { code: 404, status: 'NOT_FOUND' } });
        return;
      }
      (script[which].shift() ?? fallbackReply[which])(rec, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});
beforeEach(() => {
  recorded.length = 0;
  script.token = [];
  script.send = [];
});

const sends = () => recorded.filter((r) => r.path.endsWith('/messages/send'));
const tokens = () => recorded.filter((r) => r.path === '/token');

function capture() {
  const lines: string[] = [];
  const logger = pino(
    { level: 'debug' },
    new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    }),
  );
  return { logger, text: () => lines.join('') };
}

function mailer(overrides: Partial<GmailApiOptions> = {}, logger = silentLogger) {
  const slept: number[] = [];
  const m = new GmailApiMailer(
    {
      from: 'Resolve Support <resolve.support.demo@gmail.com>',
      clientId: 'client-id.apps.googleusercontent.com',
      clientSecret: CLIENT_SECRET,
      refreshToken: REFRESH_TOKEN,
      tokenUrl: `${base}/token`,
      apiBaseUrl: base,
      requestTimeoutMs: 2_000,
      sleep: (ms) => {
        slept.push(ms);
        return Promise.resolve();
      },
      random: () => 0.5,
      ...overrides,
    },
    logger,
  );
  return { m, slept };
}

const reply: MailMessage = {
  to: 'casey@example.org',
  subject: 'Re: Order arrived damaged – ünïcode',
  text: 'Sorry about that.\n\nWe will send a new one.',
  html: '<p>Sorry about that.</p><p>We will send a new one.</p>',
  tag: 'ticket_reply',
  fromName: 'Acme "Support" via Resolve',
  threading: {
    messageId: '01JABCDEF.reply@resolve.example',
    inReplyTo: 'CAF=customer-original@mail.gmail.com',
    references: ['CAF=customer-original@mail.gmail.com', '01JABCDEF.first@resolve.example'],
    replyTo: 'resolve.support.demo+k7x2.0123456789abcdef01234567@gmail.com',
  },
};

function rawOf(rec: Recorded | undefined): string {
  const body = JSON.parse(rec?.body ?? '{}') as { raw?: string };
  expect(body.raw).toMatch(/^[A-Za-z0-9_-]+$/); // base64url, no padding
  return Buffer.from(body.raw ?? '', 'base64url').toString('utf8');
}

describe('Gmail API transport (ADR-0020)', () => {
  it('sends the composed message with a refresh-token access token, and caches the token', async () => {
    script.token = [tokenOk('at-1')];
    const { m } = mailer();
    await m.send(reply);
    await m.send({ ...reply, threading: { messageId: 'second@resolve.example' } });
    expect(tokens()).toHaveLength(1);
    const form = new URLSearchParams(tokens()[0]?.body);
    expect(Object.fromEntries(form)).toEqual({
      grant_type: 'refresh_token',
      client_id: 'client-id.apps.googleusercontent.com',
      client_secret: CLIENT_SECRET,
      refresh_token: REFRESH_TOKEN,
    });
    expect(sends()).toHaveLength(2);
    expect(sends()[0]?.headers.authorization).toBe('Bearer at-1');
    expect(sends()[0]?.headers['content-type']).toBe('application/json');
  });

  it('keeps every header of the raw message: threading, From, Reply-To plus-address, loop marker', async () => {
    const { m } = mailer();
    await m.send(reply);
    const raw = rawOf(sends()[0]);
    expect(raw).toContain('\r\n'); // CRLF line endings (RFC 5322)
    const parsed = await PostalMime.parse(raw);
    expect(parsed.messageId).toBe('<01JABCDEF.reply@resolve.example>');
    expect(parsed.inReplyTo).toBe('<CAF=customer-original@mail.gmail.com>');
    expect(parsed.references).toBe(
      '<CAF=customer-original@mail.gmail.com> <01JABCDEF.first@resolve.example>',
    );
    // formatFrom drops the quotes of the display name; the address is always MAIL_FROM's.
    expect(parsed.from?.address).toBe('resolve.support.demo@gmail.com');
    expect(parsed.from?.name.replace(/\s+/g, ' ')).toBe('Acme Support via Resolve');
    expect(parsed.replyTo?.[0]?.address).toBe(reply.threading?.replyTo);
    expect(parsed.to?.[0]?.address).toBe('casey@example.org');
    expect(parsed.subject).toBe(reply.subject);
    expect(parsed.text?.trim()).toBe(reply.text);
    expect(parsed.html).toContain('<p>Sorry about that.</p>');
    const header = (name: string) =>
      parsed.headers.find((h) => h.key === name.toLowerCase())?.value;
    expect(header(LOOP_HEADER)).toBe('resolve');
    expect(header('Date')).toBeTruthy();
    expect(header('MIME-Version')).toBe('1.0');
    expect(header('Bcc')).toBeUndefined();
  });

  it('gives unthreaded mail a generated Message-ID on the sender domain, identical across retries', async () => {
    script.send = [
      (_r, res) => {
        json(res, 503, { error: { code: 503, status: 'UNAVAILABLE' } });
      },
    ];
    const { m } = mailer();
    await m.send({ ...reply, threading: undefined, tag: 'verify_email' });
    expect(sends()).toHaveLength(2);
    const [a, b] = sends().map((s) => rawOf(s));
    expect(a).toBe(b);
    expect((await PostalMime.parse(a ?? '')).messageId).toMatch(/^<[^@>]+@gmail\.com>$/);
  });

  it('refreshes the access token once on a 401 and resends', async () => {
    script.token = [tokenOk('at-old'), tokenOk('at-new')];
    script.send = [
      (_r, res) => {
        json(res, 401, { error: { code: 401, status: 'UNAUTHENTICATED' } });
      },
    ];
    const { m, slept } = mailer();
    await m.send(reply);
    expect(tokens()).toHaveLength(2);
    expect(sends().map((s) => s.headers.authorization)).toEqual(['Bearer at-old', 'Bearer at-new']);
    expect(slept).toEqual([]);
  });

  it('refreshes a token that is about to expire, and shares one refresh between concurrent sends', async () => {
    let now = 1_000_000;
    script.token = [tokenOk('at-short', 90), tokenOk('at-next')];
    const { m } = mailer({ now: () => now });
    await m.send(reply);
    now += 31_000; // inside the 60 s expiry skew
    await Promise.all([m.send(reply), m.send(reply), m.send(reply)]);
    expect(tokens()).toHaveLength(2);
    expect(
      sends()
        .slice(1)
        .map((s) => s.headers.authorization),
    ).toEqual(['Bearer at-next', 'Bearer at-next', 'Bearer at-next']);
  });

  it('fails as auth (not permanent) when a refreshed token is still refused', async () => {
    script.token = [tokenOk('at-1'), tokenOk('at-2')];
    const unauthorized: Reply = (_r, res) => {
      json(res, 401, { error: { code: 401, status: 'UNAUTHENTICATED' } });
    };
    script.send = [unauthorized, unauthorized];
    const { m } = mailer();
    const err = await m.send(reply).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MailTransportError);
    expect(err).toMatchObject({ kind: 'auth', status: 401 });
    expect(isPermanentMailFailure(err)).toBe(false);
    expect(sends()).toHaveLength(2);
  });

  it('retries 429 honouring Retry-After and 503 with backoff, then succeeds', async () => {
    script.send = [
      (_r, res) => {
        json(
          res,
          429,
          { error: { code: 429, errors: [{ reason: 'rateLimitExceeded' }] } },
          { 'retry-after': '2' },
        );
      },
      (_r, res) => {
        json(res, 503, { error: { code: 503, status: 'UNAVAILABLE' } });
      },
    ];
    const { m, slept } = mailer();
    await m.send(reply);
    expect(sends()).toHaveLength(3);
    // Retry-After 2 s, then equal-jitter backoff for attempt 2 (base 500 ms: 500..1000).
    expect(slept[0]).toBe(2_000);
    expect(slept[1]).toBeGreaterThanOrEqual(500);
    expect(slept[1]).toBeLessThanOrEqual(1_000);
  });

  it('gives up after maxAttempts on persistent 5xx with a transient error', async () => {
    const unavailable: Reply = (_r, res) => {
      json(res, 503, { error: { code: 503, status: 'UNAVAILABLE' } });
    };
    script.send = [unavailable, unavailable, unavailable];
    const { m } = mailer();
    const err = await m.send(reply).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'transient', status: 503 });
    expect((err as Error).message).toBe('mail delivery failed: Gmail API 503 UNAVAILABLE');
    expect(sends()).toHaveLength(3);
  });

  it('hands a long quota wait (daily sending limit) to the job queue with retryAfterMs', async () => {
    const now = Date.parse('2026-12-01T10:00:00.000Z');
    script.send = [
      (_r, res) => {
        json(res, 429, {
          error: {
            code: 429,
            message: 'User-rate limit exceeded.  Retry after 2026-12-01T18:30:00.000Z',
            errors: [{ reason: 'rateLimitExceeded' }],
          },
        });
      },
    ];
    const { m, slept } = mailer({ now: () => now });
    const err = await m.send(reply).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'quota', status: 429, retryAfterMs: 8.5 * 3_600_000 });
    expect(sends()).toHaveLength(1);
    expect(slept).toEqual([]);
  });

  it('treats 403 rate-limit reasons as quota and other 403s as auth', async () => {
    script.send = [
      (_r, res) => {
        json(res, 403, { error: { code: 403, errors: [{ reason: 'dailyLimitExceeded' }] } });
      },
      (_r, res) => {
        json(res, 403, {
          error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] },
        });
      },
    ];
    const { m } = mailer();
    const err = await m.send(reply).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'auth', status: 403 });
    expect((err as Error).message).toContain('insufficientPermissions');
    expect((err as Error).message).toContain('GMAIL_REFRESH_TOKEN');
    expect(sends()).toHaveLength(2);
  });

  it('fails permanently, without retrying, when Gmail refuses the message (400, 413)', async () => {
    for (const status of [400, 413]) {
      recorded.length = 0;
      script.send = [
        (_r, res) => {
          json(res, status, {
            error: {
              code: status,
              message: 'Invalid To header',
              errors: [{ reason: 'invalidArgument' }],
            },
          });
        },
      ];
      const { m, slept } = mailer();
      const err = await m.send(reply).catch((e: unknown) => e);
      expect(err).toMatchObject({ kind: 'permanent', status });
      expect(isPermanentMailFailure(err)).toBe(true);
      // Gmail's free text (which may echo addresses) stays out of the error.
      expect((err as Error).message).not.toContain('Invalid To header');
      expect(sends()).toHaveLength(1);
      expect(slept).toEqual([]);
    }
  });

  it('reports a revoked refresh token (invalid_grant) as auth, without sending', async () => {
    script.token = [
      (_r, res) => {
        json(res, 400, {
          error: 'invalid_grant',
          error_description: 'Token has been expired or revoked.',
        });
      },
    ];
    const { m } = mailer();
    const err = await m.send(reply).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'auth', status: 400 });
    expect((err as Error).message).toContain('invalid_grant');
    expect(sends()).toHaveLength(0);
    expect(tokens()).toHaveLength(1);
  });

  it('refuses a token without the gmail.send scope', async () => {
    script.token = [
      (_r, res) => {
        json(res, 200, { access_token: 'at', expires_in: 3_600, scope: 'openid email' });
      },
    ];
    const { m } = mailer();
    await expect(m.send(reply)).rejects.toMatchObject({ kind: 'auth' });
    expect(sends()).toHaveLength(0);
  });

  it('does not retry a send that timed out (outcome unknown); the job queue retries it later', async () => {
    script.send = [
      () => {
        // never answers
      },
    ];
    const { m } = mailer({ requestTimeoutMs: 150 });
    const err = await m.send(reply).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'transient', status: undefined, outcomeUnknown: true });
    expect((err as Error).message).toContain('timed out after 150 ms');
    expect(sends()).toHaveLength(1);
  });

  it('retries a token request that timed out (no mail was sent)', async () => {
    script.token = [
      () => {
        // never answers
      },
    ];
    const { m } = mailer({ requestTimeoutMs: 150 });
    await m.send(reply);
    expect(tokens()).toHaveLength(2);
    expect(sends()).toHaveLength(1);
  });

  it('retries an endpoint that refuses the connection (nothing was sent) as transient', async () => {
    // A port that was just free: connecting is refused (ECONNREFUSED).
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const closedPort = (probe.address() as AddressInfo).port;
    await new Promise((r) => probe.close(r));
    const { m, slept } = mailer({
      apiBaseUrl: `http://127.0.0.1:${String(closedPort)}`,
      maxAttempts: 2,
    });
    const err = await m.send(reply).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'transient', outcomeUnknown: false });
    expect((err as Error).message).toBe(
      'mail delivery failed: Gmail API request failed (could not connect)',
    );
    expect(slept).toHaveLength(1); // one in-process retry before giving up
  });

  it('never resends in-process when the connection drops after the request was sent', async () => {
    // Reviewer reproduction: the stub reads the whole request, then destroys the socket; the
    // next request would be answered 200. Gmail may have accepted the first one, so one send()
    // must post it only once and leave the decision to the job queue.
    script.send = [
      (_r, res) => {
        res.socket?.destroy();
      },
      sendOk,
    ];
    const { m, slept } = mailer();
    const err = await m.send(reply).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MailTransportError);
    expect(err).toMatchObject({ kind: 'transient', outcomeUnknown: true, status: undefined });
    expect((err as Error).message).toBe('mail delivery failed: Gmail API request failed (network)');
    expect(sends()).toHaveLength(1);
    expect(slept).toEqual([]);
  });

  it('does not retry a 500 backendError in-process (Gmail may have sent it)', async () => {
    for (const status of [500, 502, 504]) {
      recorded.length = 0;
      script.send = [
        (_r, res) => {
          json(res, status, { error: { code: status, errors: [{ reason: 'backendError' }] } });
        },
        sendOk,
      ];
      const { m, slept } = mailer();
      const err = await m.send(reply).catch((e: unknown) => e);
      expect(err).toMatchObject({ kind: 'transient', status, outcomeUnknown: true });
      expect(sends()).toHaveLength(1);
      expect(slept).toEqual([]);
    }
  });

  it('treats account-level 400s and other 4xx as auth, not as a bad message', async () => {
    for (const [status, reason] of [
      [400, 'failedPrecondition'],
      [400, undefined],
      [404, 'notFound'],
    ] as const) {
      recorded.length = 0;
      script.send = [
        (_r, res) => {
          json(res, status, {
            error: { code: status, ...(reason ? { errors: [{ reason }] } : {}) },
          });
        },
      ];
      const { m } = mailer();
      const err = await m.send(reply).catch((e: unknown) => e);
      expect(err).toMatchObject({ kind: 'auth', status });
      expect(isPermanentMailFailure(err)).toBe(false);
      expect(sends()).toHaveLength(1);
    }
  });

  it('floors a zero Retry-After in-process (no tight retry loop)', async () => {
    const limited: Reply = (_r, res) => {
      json(res, 429, { error: { code: 429 } }, { 'retry-after': '0' });
    };
    script.send = [limited, limited, limited];
    const { m, slept } = mailer({ retryBaseMs: 250 });
    const err = await m.send(reply).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'quota', retryAfterMs: 0 });
    expect(slept).toEqual([250, 250]);
  });

  it('keeps a malformed token-endpoint error string out of the message', async () => {
    script.token = [
      (_r, res) => {
        json(res, 400, { error: 'bad grant for casey@example.org\nX-Injected: 1' });
      },
    ];
    const { m } = mailer();
    const err = await m.send(reply).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'auth', status: 400 });
    expect((err as Error).message).toMatch(/^mail delivery failed: Gmail token endpoint 400 \(/);
    expect((err as Error).message).not.toContain('casey');
  });

  it('recognises connect-phase errors through the fetch cause chain', () => {
    const coded = (code: string) => Object.assign(new Error(code), { code });
    const fetchFailed = (cause: unknown) => new TypeError('fetch failed', { cause });
    expect(isConnectPhaseError(fetchFailed(coded('ECONNREFUSED')))).toBe(true);
    expect(isConnectPhaseError(fetchFailed(coded('ENOTFOUND')))).toBe(true);
    expect(isConnectPhaseError(fetchFailed(coded('EAI_AGAIN')))).toBe(true);
    expect(
      isConnectPhaseError(
        fetchFailed(new AggregateError([coded('ECONNREFUSED'), coded('ENETUNREACH')])),
      ),
    ).toBe(true);
    expect(isConnectPhaseError(fetchFailed(coded('ECONNRESET')))).toBe(false);
    expect(isConnectPhaseError(fetchFailed(coded('UND_ERR_SOCKET')))).toBe(false);
    expect(
      isConnectPhaseError(fetchFailed(new AggregateError([coded('ECONNREFUSED'), coded('EPIPE')]))),
    ).toBe(false);
    expect(isConnectPhaseError(fetchFailed(undefined))).toBe(false);
    expect(isConnectPhaseError('ECONNREFUSED')).toBe(false);
  });

  it('never logs the client secret, refresh token or access token', async () => {
    script.token = [tokenOk('at-SECRET-ACCESS-TOKEN'), tokenOk('at-SECRET-ACCESS-TOKEN-2')];
    script.send = [
      (_r, res) => {
        json(res, 401, { error: { code: 401, status: 'UNAUTHENTICATED' } });
      },
      (_r, res) => {
        json(res, 503, { error: { code: 503 } });
      },
    ];
    const log = capture();
    const { m } = mailer({}, log.logger);
    await m.send(reply);
    const text = log.text();
    expect(text).toContain('gmail api send failed');
    expect(text).toContain('mail sent');
    for (const secret of [CLIENT_SECRET, REFRESH_TOKEN, 'at-SECRET-ACCESS-TOKEN']) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toContain('casey@example.org');
  });

  it('requires all three OAuth values', () => {
    expect(
      () =>
        new GmailApiMailer(
          { from: 'a@b.c', clientId: 'x', clientSecret: '', refreshToken: 'y' },
          silentLogger,
        ),
    ).toThrow(/GMAIL_CLIENT_SECRET/);
  });

  it('createMailer builds the Gmail transport, with the SMTP fallback when configured', () => {
    const gmail = {
      transport: 'gmail_api' as const,
      from: 'a@gmail.com',
      gmail: { clientId: 'id', clientSecret: 'secret', refreshToken: 'token' },
    };
    expect(createMailer(gmail, silentLogger)).toBeInstanceOf(GmailApiMailer);
    expect(
      createMailer(
        { ...gmail, fallback: { host: 'smtp-relay.brevo.com', port: 2525, secure: false } },
        silentLogger,
      ),
    ).toBeInstanceOf(FailoverMailer);
  });

  it('falls back only when the primary certainly did not send, and rethrows the primary error', async () => {
    const recordingMailer = (fail?: Error) => {
      const sent: string[] = [];
      return {
        sent,
        send: (m: MailMessage) => {
          sent.push(m.tag);
          return fail ? Promise.reject(fail) : Promise.resolve();
        },
      };
    };
    const cases: [Error, boolean][] = [
      [new MailTransportError('permanent', 'refused', { status: 400 }), false],
      [new MailTransportError('quota', 'limit', { status: 429, retryAfterMs: 60_000 }), false],
      [new MailTransportError('transient', 'timed out', { outcomeUnknown: true }), false],
      [new MailTransportError('transient', '500', { status: 500, outcomeUnknown: true }), false],
      [new MailTransportError('transient', 'could not connect'), true],
      [new MailTransportError('auth', 'invalid_grant', { status: 400 }), true],
      [new Error('smtp: connection refused'), true],
    ];
    for (const [primaryError, handedOver] of cases) {
      const primary = recordingMailer(primaryError);
      const fallback = recordingMailer();
      const failover = new FailoverMailer(primary, fallback, silentLogger);
      if (handedOver) {
        await failover.send(reply);
      } else {
        await expect(failover.send(reply)).rejects.toBe(primaryError);
      }
      expect(primary.sent).toHaveLength(1);
      expect(fallback.sent).toHaveLength(handedOver ? 1 : 0);
    }
    // Both failing: the primary's error (and failure class) reaches the caller.
    const primaryError = new MailTransportError('auth', 'invalid_grant', { status: 400 });
    const both = new FailoverMailer(
      recordingMailer(primaryError),
      recordingMailer(new Error('relay down')),
      silentLogger,
    );
    await expect(both.send(reply)).rejects.toBe(primaryError);
  });

  it('parses Retry-After as seconds or an HTTP date', () => {
    const now = Date.parse('2026-12-01T10:00:00Z');
    expect(parseRetryAfter('7', now)).toBe(7_000);
    expect(parseRetryAfter('Tue, 01 Dec 2026 10:00:30 GMT', now)).toBe(30_000);
    expect(parseRetryAfter('soon', now)).toBeUndefined();
    expect(parseRetryAfter(null, now)).toBeUndefined();
  });
});
