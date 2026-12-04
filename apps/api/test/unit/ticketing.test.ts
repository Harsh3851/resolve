import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { DEFAULT_MAIL_LIMITS, GuardedMailer } from '../../src/infra/mail/guarded-mailer.js';
import { MemoryQuotaStore } from '../../src/infra/quota/quota-store.js';
import { parseEncryptionKeys, SecretBox } from '../../src/infra/security/encryption.js';
import { isTransientError } from '../../src/infra/transient.js';
import { isSenderVerified } from '../../src/modules/inbound/sender-auth.js';
import { parsePostmark } from '../../src/modules/inbound/webhooks/parsers.js';
import {
  buildInboundEmail,
  capAttachments,
  normaliseAttachment,
  normaliseMessageId,
  parseMessageIdList,
  parseMime,
  sanitizeEmailHtml,
  type InboundEmail,
} from '../../src/modules/inbound/email.js';
import {
  classify,
  mailboxKey,
  plusAddress,
  plusTagFor,
  replyTokenIn,
  splitPlusTag,
} from '../../src/modules/inbound/filters.js';
import { RealtimeHub } from '../../src/modules/realtime/hub.js';
import { decodeCursor, encodeCursor } from '../../src/modules/tickets/repository.js';
import {
  initialSla,
  pendingDeadlines,
  reopenSla,
  retargetSla,
  slaJobs,
  slaSummary,
} from '../../src/modules/tickets/sla-timers.js';
import { silentLogger } from '../helpers/test-app.js';

const email = (over: Partial<Parameters<typeof buildInboundEmail>[0]> = {}): InboundEmail =>
  buildInboundEmail({
    provider: 'imap',
    messageId: 'abc@x',
    inReplyTo: null,
    references: [],
    from: { address: 'ann@customer.example', name: 'Ann' },
    to: [{ address: 'resolve.support.demo+acme@gmail.com', name: null }],
    cc: [],
    deliveredTo: [],
    subject: 'Help',
    text: 'hi',
    html: null,
    attachments: [],
    headers: new Map(),
    ...over,
  });

describe('inbound email normalisation', () => {
  it('normalises Message-IDs and reference lists', () => {
    expect(normaliseMessageId(' <a.b@c> ')).toBe('a.b@c');
    expect(normaliseMessageId('<has space@x>')).toBeNull();
    expect(normaliseMessageId('')).toBeNull();
    expect(parseMessageIdList('<a@x> <b@x>\r\n <a@x>')).toEqual(['a@x', 'b@x']);
  });

  it('sanitises HTML with an allowlist (scripts, handlers, images, js: links removed)', () => {
    const html = sanitizeEmailHtml(
      '<div onclick="x()"><b>Hi</b><script>evil()</script><style>p{}</style><img src="https://t/p.gif"><a href="javascript:alert(1)">a</a><a href="https://ok.example">b</a><iframe src="x"></iframe></div>',
    );
    expect(html).toBe(
      '<div><b>Hi</b><a rel="noopener noreferrer nofollow" target="_blank">a</a><a href="https://ok.example" rel="noopener noreferrer nofollow" target="_blank">b</a></div>',
    );
    expect(sanitizeEmailHtml('<script>x</script>')).toBeNull();
  });

  it('keeps block tags outside the allowlist as blocks (re-review 3)', () => {
    expect(
      sanitizeEmailHtml(
        '<dl><dt>Card</dt><dd>1</dd></dl><section id="s">2</section><label for="x">3</label>',
      ),
    ).toBe('<div>Card</div><div>1</div><div>2</div><div>3</div>');
  });

  it('derives text from HTML, caps attachments at 10 MB, synthesises missing Message-IDs', () => {
    const e = email({ text: null, html: '<p>Line &amp; one</p><p>two</p>', messageId: null });
    expect(e.text).toBe('Line & one\ntwo');
    expect(e.messageId).toMatch(/^missing-[a-f0-9]{40}@resolve\.invalid$/);
    expect(email({ text: null, html: null, messageId: null }).messageId).toBe(
      email({ text: null, html: null, messageId: null }).messageId,
    );
    const big = (n: number) => ({
      name: `f${String(n)}`,
      size: 4 * 1024 * 1024,
      contentType: 'x/y',
      sha256: null,
    });
    const capped = capAttachments([big(1), big(2), big(3)]);
    expect(capped.kept.map((a) => a.name)).toEqual(['f1', 'f2']);
    expect(capped.omitted).toBe(1);
    expect(capped.omittedNames).toEqual(['f3']);
  });

  it('parses raw MIME (multipart, attachments, threading headers)', async () => {
    const raw = [
      'From: "Ann" <Ann@Customer.example>',
      'To: resolve.support.demo+acme@gmail.com',
      'Subject: =?UTF-8?B?w4lsw6hu?=',
      'Message-ID: <m1@customer.example>',
      'In-Reply-To: <out1@resolve.test>',
      'References: <m0@customer.example> <out1@resolve.test>',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="b"',
      '',
      '--b',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Body text',
      '--b',
      'Content-Type: application/pdf; name="a.pdf"',
      'Content-Disposition: attachment; filename="a.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('PDFDATA').toString('base64'),
      '--b--',
      '',
    ].join('\r\n');
    const e = await parseMime(raw, 'imap');
    expect(e).toMatchObject({
      messageId: 'm1@customer.example',
      inReplyTo: 'out1@resolve.test',
      references: ['m0@customer.example', 'out1@resolve.test'],
      from: { address: 'ann@customer.example', name: 'Ann' },
      subject: 'Élèn',
      text: 'Body text',
    });
    expect(e.attachments).toEqual([
      {
        name: 'a.pdf',
        size: 7,
        contentType: 'application/pdf',
        sha256: expect.stringMatching(/^[a-f0-9]{64}$/) as string,
        // Small enough to be stored: the bytes travel with the mail (ADR-0022).
        content: expect.any(Uint8Array) as Uint8Array,
      },
    ]);
  });
});

describe('inbound filters and routing', () => {
  const own = { ownAddresses: ['resolve.support.demo@gmail.com'] };
  it('classifies bounces, auto-replies and loops; lets normal mail through', () => {
    expect(classify(email(), own)).toBeNull();
    expect(
      classify(email({ from: { address: 'mailer-daemon@mx.example', name: null } }), own),
    ).toBe('bounce');
    expect(
      classify(
        email({
          headers: new Map([['content-type', 'multipart/report; report-type=delivery-status']]),
        }),
        own,
      ),
    ).toBe('bounce');
    expect(classify(email({ headers: new Map([['x-failed-recipients', 'a@b']]) }), own)).toBe(
      'bounce',
    );
    expect(classify(email({ headers: new Map([['auto-submitted', 'auto-replied']]) }), own)).toBe(
      'auto_reply',
    );
    expect(classify(email({ headers: new Map([['auto-submitted', 'no']]) }), own)).toBeNull();
    expect(classify(email({ headers: new Map([['precedence', 'bulk']]) }), own)).toBe('auto_reply');
    expect(classify(email({ subject: 'Automatic reply: away' }), own)).toBe('auto_reply');
    expect(classify(email({ headers: new Map([['x-resolve-mailer', 'resolve']]) }), own)).toBe(
      'loop',
    );
    expect(
      classify(
        email({ from: { address: 'resolvesupportdemo+x@googlemail.com', name: null } }),
        own,
      ),
    ).toBe('loop');
    expect(classify(email({ from: null }), own)).toBe('no_sender');
  });

  it('extracts plus tags (Gmail dot-insensitive) and reply tokens', () => {
    expect(mailboxKey('Re.Solve+tag@GMAIL.com')).toBe('resolve@gmail.com');
    expect(mailboxKey('a.b+c@example.com')).toBe('a.b@example.com');
    const e = email({
      to: [{ address: 'someone@else.example', name: null }],
      deliveredTo: ['resolvesupportdemo+acme.0123456789abcdef01234567@gmail.com'],
    });
    expect(plusTagFor(e, 'resolve.support.demo@gmail.com')).toBe('acme.0123456789abcdef01234567');
    expect(splitPlusTag('acme.0123')).toEqual({ addressKey: 'acme', replyToken: '0123' });
    expect(splitPlusTag('acme')).toEqual({ addressKey: 'acme', replyToken: null });
    expect(replyTokenIn(e)).toBe('0123456789abcdef01234567');
    expect(
      plusTagFor(
        email({ to: [{ address: 'other+x@gmail.com', name: null }] }),
        'resolve.support.demo@gmail.com',
      ),
    ).toBeNull();
    expect(plusAddress('inbox@gmail.com', 'k.t')).toBe('inbox+k.t@gmail.com');
  });
});

describe('SLA timers', () => {
  const t0 = new Date('2026-11-29T10:00:00Z');
  const targets = { firstResponseMins: 30, resolutionMins: 240 };
  it('computes deadlines, pending timers, re-targeting and reopen cycles', () => {
    const sla = initialSla(targets, t0);
    const state = { sla, status: 'open' as const, firstResponseAt: null, createdAt: t0 };
    expect(pendingDeadlines(state).map((d) => d.kind)).toEqual(['first_response', 'resolution']);
    expect(slaSummary(state)).toEqual({
      slaDueAt: new Date('2026-11-29T10:30:00Z'),
      slaBreached: false,
    });
    const responded = { ...state, firstResponseAt: new Date('2026-11-29T10:05:00Z') };
    expect(pendingDeadlines(responded).map((d) => d.kind)).toEqual(['resolution']);
    expect(pendingDeadlines({ ...state, status: 'resolved' })).toEqual([]);
    const urgent = retargetSla(state, { firstResponseMins: 5, resolutionMins: 60 });
    expect(urgent.firstResponseDueAt).toEqual(new Date('2026-11-29T10:05:00Z'));
    const breached = { ...sla, resolutionBreachedAt: new Date('2026-11-29T14:00:00Z') };
    const reopened = reopenSla(breached, targets, new Date('2026-11-30T10:00:00Z'));
    expect(reopened).toMatchObject({
      resolutionBreachedAt: null,
      resolutionDueAt: new Date('2026-11-30T14:00:00Z'),
    });
    expect(initialSla(null, t0).firstResponseDueAt).toBeNull();
    const jobs = slaJobs('01JDZ8Q6V3C2M4X7Y9B0N1P2R3', 'abc', state);
    expect(jobs.map((j) => j.idempotencyKey)).toEqual([
      `sla:abc:first_response:${String(new Date('2026-11-29T10:30:00Z').getTime())}`,
      `sla:abc:resolution:${String(new Date('2026-11-29T14:00:00Z').getTime())}`,
    ]);
  });
});

describe('cursor and secret box', () => {
  it('round-trips cursors and rejects tampered ones', () => {
    const c = encodeCursor(1_700_000_000_000, '0123456789abcdef01234567');
    expect(decodeCursor(c)).toEqual({ value: 1_700_000_000_000, id: '0123456789abcdef01234567' });
    expect(decodeCursor(Buffer.from('[1,"zz"]').toString('base64url'))).toBeNull();
    expect(decodeCursor('not-base64-json')).toBeNull();
  });

  it('encrypts with AES-256-GCM bound to its row; rotation keeps old ciphertexts readable', () => {
    const k1 = `k1:${Buffer.alloc(32, 1).toString('base64')}`;
    const k2 = `k2:${Buffer.alloc(32, 2).toString('base64')}`;
    const old = new SecretBox(parseEncryptionKeys(k1));
    const ct = old.encrypt('mailgun-key', 'channels:A:signing_secret');
    expect(ct).toMatch(/^v1:k1:/);
    const rotated = new SecretBox(parseEncryptionKeys(`${k2},${k1}`));
    expect(rotated.decrypt(ct, 'channels:A:signing_secret')).toBe('mailgun-key');
    expect(rotated.encrypt('x', 'a')).toMatch(/^v1:k2:/);
    expect(() => rotated.decrypt(ct, 'channels:B:signing_secret')).toThrow();
    expect(() => parseEncryptionKeys('k1:short')).toThrow(/32-byte/);
    expect(new SecretBox([]).available).toBe(false);
  });
});

describe('realtime hub', () => {
  class FakeRes extends EventEmitter {
    chunks: string[] = [];
    writableEnded = false;
    full = false;
    write(chunk: string): boolean {
      this.chunks.push(chunk);
      return !this.full;
    }
    end(): void {
      this.writableEnded = true;
    }
    destroy(): void {
      this.writableEnded = true;
    }
  }
  const hub = () =>
    new RealtimeHub({
      logger: silentLogger,
      limits: {
        perUser: 2,
        perWorkspace: 3,
        perInstance: 4,
        heartbeatMs: 60_000,
        maxBufferedBytes: 500,
      },
      resolveRole: () => Promise.resolve('agent'),
    });
  const ev = (seq: number, type: 'ticket.created' | 'channel.changed' = 'ticket.created') => ({
    _id: undefined as never,
    workspaceId: 'W',
    seq,
    type,
    data: { n: seq },
    actor: { type: 'system' as const, id: null },
    createdAt: new Date(),
  });

  it('enforces per-user, per-workspace and per-instance caps', () => {
    const h = hub();
    const reg = (ws: string, user: string) =>
      h.register({
        workspaceId: ws,
        userId: user,
        sessionId: 's',
        role: 'agent',
        res: new FakeRes() as unknown as ServerResponse,
        expiresAt: Date.now() + 60_000,
      });
    reg('W', 'u1');
    reg('W', 'u1');
    expect(h.canOpen('W', 'u1')).toBe('user');
    reg('W', 'u2');
    expect(h.canOpen('W', 'u3')).toBe('workspace');
    reg('X', 'u3');
    expect(h.canOpen('Y', 'u4')).toBe('instance');
    h.beginDrain();
    expect(h.size).toBe(0);
    expect(h.canOpen('Y', 'u4')).toBe('draining');
  });

  it('buffers live events during replay, filters by role, and cuts off slow consumers', () => {
    const h = hub();
    const res = new FakeRes();
    const s = h.register({
      workspaceId: 'W',
      userId: 'u',
      sessionId: 's',
      role: 'agent',
      res: res as unknown as ServerResponse,
      expiresAt: Date.now() + 60_000,
    });
    h.dispatch(ev(3));
    s.deliver(ev(1));
    s.deliver(ev(2, 'channel.changed')); // agents lack channels.manage: skipped, seq still advances
    s.goLive();
    h.dispatch(ev(3)); // duplicate of the buffered one
    h.dispatch(ev(4));
    const ids = res.chunks.filter((c) => c.startsWith('id:')).map((c) => /^id: (\d+)/.exec(c)?.[1]);
    expect(ids).toEqual(['1', '3', '4']);
    res.full = true;
    h.dispatch(ev(5)); // write() returns false: socket is full
    for (let i = 6; i < 20; i++) h.dispatch(ev(i));
    expect(s.isClosed).toBe(true);
    expect(h.size).toBe(0);
  });

  it('closing a paused (blocked) stream frees its replay slot; a full queue is refused (RM3)', async () => {
    const h = new RealtimeHub({
      logger: silentLogger,
      limits: {
        perUser: 10,
        perWorkspace: 10,
        perInstance: 10,
        heartbeatMs: 60_000,
        maxConcurrentReplays: 1,
        maxReplayQueue: 1,
        replaySlotTimeoutMs: 200,
      },
      resolveRole: () => Promise.resolve('agent'),
    });
    const res = new FakeRes();
    let destroyed = false;
    res.destroy = () => {
      destroyed = true;
      res.writableEnded = true;
    };
    const s = h.register({
      workspaceId: 'W',
      userId: 'u',
      sessionId: 's',
      role: 'agent',
      res: res as unknown as ServerResponse,
      expiresAt: Date.now() + 60_000,
    });
    const release = await h.acquireReplay();
    expect(release).not.toBeNull();
    res.full = true;
    s.deliver(ev(1)); // the client stopped reading: the socket is blocked
    expect(s.isBlocked).toBe(true);
    let resolved: boolean | null = null;
    const waiting = s.drained(60_000).then((ok) => (resolved = ok));
    // Reviewer probe: a second replay waits for the slot; a third is refused at once (queue bound).
    const second = h.acquireReplay(5_000);
    expect(await h.acquireReplay(5_000)).toBeNull();
    s.close('token_expired'); // never emits 'close' on a socket that stopped reading
    await waiting;
    expect(resolved).toBe(true); // the replay loop wakes up...
    expect(destroyed).toBe(true); // ...and the socket is destroyed, not left half-ended
    release?.(); // which lets the router release its slot
    expect(await second).not.toBeNull();
    // A drained() wait also gives up at its deadline (the router then ends the stream).
    const r2 = new FakeRes();
    r2.full = true;
    const s2 = h.register({
      workspaceId: 'W',
      userId: 'u2',
      sessionId: 's',
      role: 'agent',
      res: r2 as unknown as ServerResponse,
      expiresAt: Date.now() + 60_000,
    });
    s2.deliver(ev(1));
    expect(await s2.drained(50)).toBe(false);
    // And a slot that never frees up times out instead of waiting forever.
    expect(await h.acquireReplay(50)).toBeNull();
  });
});

describe('mail guard budget slices for customer replies', () => {
  const sent: string[] = [];
  const inner = {
    send: (m: { tag: string }) => {
      sent.push(m.tag);
      return Promise.resolve();
    },
  };
  const mail = (
    tag: 'invite' | 'ticket_reply' | 'verify_email',
    i: number,
    workspaceId?: string,
  ) => ({
    to: `r${String(i)}@example.com`,
    subject: 's',
    text: 't',
    html: 'h',
    tag,
    ...(workspaceId ? { workspaceId } : {}),
  });
  const limits = {
    perRecipientHour: 3,
    perRecipientDay: 10,
    dailyBudget: 20,
    priorityReserve: 5,
    perClass: { ticket_reply: { perRecipientHour: 3, perRecipientDay: 5 } },
    replyReserve: 6,
    replyPerWorkspaceDay: 4,
  };

  it('invites cannot consume the reply slice; one workspace cannot drain it; reserves hold', async () => {
    const guard = new GuardedMailer(inner, new MemoryQuotaStore(), limits, silentLogger);
    let invites = 0;
    for (let i = 0; i < 30; i++) {
      await guard.send(mail('invite', i)).then(
        () => invites++,
        () => undefined,
      );
    }
    expect(invites).toBe(20 - 5 - 6); // notices stop at budget - priority - reply reserve
    let wsA = 0;
    for (let i = 0; i < 10; i++) {
      await guard.send(mail('ticket_reply', 100 + i, 'WSA')).then(
        () => wsA++,
        () => undefined,
      );
    }
    expect(wsA).toBe(4); // per-workspace cap
    let wsB = 0;
    for (let i = 0; i < 10; i++) {
      await guard.send(mail('ticket_reply', 200 + i, 'WSB')).then(
        () => wsB++,
        () => undefined,
      );
    }
    expect(wsB).toBe(2); // the rest of the reply slice (6 - 4)
    let verify = 0;
    for (let i = 0; i < 10; i++) {
      await guard.send(mail('verify_email', 300 + i)).then(
        () => verify++,
        () => undefined,
      );
    }
    expect(verify).toBe(5); // the priority reserve is untouched
  });

  it('allows several replies to one customer per hour (conversation caps)', async () => {
    const guard = new GuardedMailer(
      inner,
      new MemoryQuotaStore(),
      { ...limits, dailyBudget: 100 },
      silentLogger,
    );
    const one = { ...mail('ticket_reply', 1, 'WS'), to: 'same@example.com' };
    for (let i = 0; i < 3; i++) await guard.send(one);
    await expect(guard.send(one)).rejects.toMatchObject({ quota: 'recipient' });
  });
});

describe('Phase 3 review hardening (units)', () => {
  it('normalises hostile attachment metadata (C1)', () => {
    expect(
      normaliseAttachment({ name: '  ', size: -5, contentType: ';', sha256: null }, 0),
    ).toEqual({
      name: 'attachment-1',
      size: 0,
      contentType: 'application/octet-stream',
      sha256: null,
    });
    expect(
      normaliseAttachment(
        { name: 'a.pdf', size: 3, contentType: 'Application/PDF', sha256: 'x' },
        2,
      ),
    ).toMatchObject({ name: 'a.pdf', contentType: 'application/pdf' });
  });

  it('classifies transient vs permanent failures (C1)', () => {
    expect(isTransientError(Object.assign(new Error('x'), { name: 'MongoNetworkError' }))).toBe(
      true,
    );
    expect(isTransientError({ code: 'ECONNREFUSED' })).toBe(true);
    expect(isTransientError({ errorLabels: ['TransientTransactionError'] })).toBe(true);
    expect(isTransientError(new Error('Path `contentType` is required'))).toBe(false);
    expect(isTransientError(new Error('BSONObj size: 17000000 is invalid'))).toBe(false);
  });

  it('verifies senders only from trusted verdicts aligned with the From domain (M1)', () => {
    const opts = { trustedAuthservIds: ['mx.google.com'] };
    const withAuth = (value: string, from = 'ann@shop.example') =>
      email({
        from: { address: from, name: null },
        headers: new Map([['authentication-results', value]]),
      });
    expect(
      isSenderVerified(withAuth('mx.google.com; dmarc=pass header.from=shop.example'), opts),
    ).toBe(true);
    expect(
      isSenderVerified(withAuth('mx.google.com; dkim=pass header.i=@mail.shop.example'), opts),
    ).toBe(true);
    expect(
      isSenderVerified(withAuth('mx.google.com; dkim=pass header.i=@evil.example'), opts),
    ).toBe(false);
    expect(
      isSenderVerified(withAuth('mx.google.com; spf=pass smtp.mailfrom=bounce@shop.example'), opts),
    ).toBe(true);
    expect(isSenderVerified(withAuth('evil.example; dmarc=pass'), opts)).toBe(false);
    expect(isSenderVerified(withAuth('mx.google.com; dmarc=fail; dkim=fail'), opts)).toBe(false);
    expect(isSenderVerified(email(), opts)).toBe(false);
    // Through a webhook provider, an Authentication-Results header is sender-controlled.
    const viaPostmark = { ...withAuth('mx.google.com; dmarc=pass'), provider: 'postmark' as const };
    expect(isSenderVerified(viaPostmark, opts)).toBe(false);
  });

  it('parses Authentication-Results per RFC 8601 with PSL alignment (RM2)', () => {
    const opts = { trustedAuthservIds: ['mx.google.com'] };
    const check = (value: string, from = 'ann@customer.example') =>
      isSenderVerified(
        email({
          from: { address: from, name: null },
          headers: new Map([['authentication-results', value]]),
        }),
        opts,
      );
    // A real Gmail-style header (folded, with comments).
    const gmail = [
      'mx.google.com;',
      '       dkim=pass header.i=@customer.example header.s=s1 header.b=AbC123;',
      '       spf=pass (google.com: domain of ann@customer.example designates 192.0.2.1 as permitted sender) smtp.mailfrom=ann@customer.example;',
      '       dmarc=pass (p=NONE sp=NONE dis=NONE) header.from=customer.example',
    ].join('\r\n');
    expect(check(gmail)).toBe(true);
    // Reviewer vectors: a quoted envelope local part, a pass for another From, a bare-suffix d=.
    expect(
      check(
        'mx.google.com; spf=fail (google.com: domain of "x;dmarc=pass"@evil.example does not designate 192.0.2.9 as permitted sender) smtp.mailfrom="x;dmarc=pass"@evil.example',
      ),
    ).toBe(false);
    expect(check('mx.google.com; dmarc=pass header.from=evil.example')).toBe(false);
    expect(check('mx.google.com; dkim=pass header.d=example')).toBe(false);
    expect(check('mx.google.com; dmarc=pass')).toBe(false); // no header.from to compare
    expect(
      check('mx.google.com; spf=neutral (dmarc=pass; dkim=pass) smtp.mailfrom=x@evil.example'),
    ).toBe(false);
    expect(check('mx.google.com.evil.example; dmarc=pass header.from=customer.example')).toBe(
      false,
    );
    expect(check('mx.google.com; spf=pass (unterminated smtp.mailfrom=ann@customer.example')).toBe(
      false,
    );
    // Relaxed alignment by organisational domain (public suffix list, private suffixes too).
    expect(check('mx.google.com; dkim=pass header.d=mail.customer.example')).toBe(true);
    expect(check('mx.google.com; dkim=pass header.d=other.co.uk', 'x@shop.co.uk')).toBe(false);
    expect(check('mx.google.com; dkim=pass header.d=mail.shop.co.uk', 'x@shop.co.uk')).toBe(true);
    expect(check('mx.google.com; dkim=pass header.d=b.github.io', 'x@a.github.io')).toBe(false);
    expect(check('mx.google.com; spf=pass smtp.mailfrom="odd;local"@customer.example')).toBe(true);
  });

  it('drops an ambiguous Postmark SPF verdict (two Received-SPF headers, RL1)', () => {
    const body = (spf: string[]) =>
      Buffer.from(
        JSON.stringify({
          MessageID: 'pm-1',
          FromFull: { Email: 'ann@customer.example', Name: 'Ann' },
          ToFull: [{ Email: 'support@inbound.example.com' }],
          Subject: 'Hi',
          TextBody: 'x',
          Headers: spf.map((Value) => ({ Name: 'Received-SPF', Value })),
        }),
      );
    const pass =
      'Pass (sender SPF authorized) identity=mailfrom; envelope-from=ann@customer.example';
    const opts = { trustedAuthservIds: [] };
    expect(isSenderVerified(parsePostmark(body([pass])), opts)).toBe(true);
    expect(isSenderVerified(parsePostmark(body([pass, 'Fail identity=mailfrom'])), opts)).toBe(
      false,
    );
  });

  it('caps young workspaces, unsolicited replies and each member across workspaces (H2)', async () => {
    const sent: string[] = [];
    const guard = new GuardedMailer(
      { send: (m) => (sent.push(m.to), Promise.resolve()) },
      new MemoryQuotaStore(),
      {
        perRecipientHour: 100,
        perRecipientDay: 100,
        dailyBudget: 1_000,
        priorityReserve: 10,
        perClass: { ticket_reply: { perRecipientHour: 100, perRecipientDay: 100 } },
        replyReserve: 0,
        replyPerWorkspaceDay: 50,
        replyYoungWorkspaceDay: 3,
        replyUnsolicitedPerWorkspaceDay: 2,
        replyPerUserDay: 4,
      },
      silentLogger,
    );
    const reply = (i: number, extra: Record<string, unknown>) =>
      guard
        .send({
          to: `c${String(i)}@x.example`,
          subject: 's',
          text: 't',
          html: 'h',
          tag: 'ticket_reply',
          ...extra,
        })
        .then(
          () => true,
          () => false,
        );
    const young = await Promise.all(
      [1, 2, 3, 4].map((i) => reply(i, { workspaceId: 'Y', workspaceYoung: true })),
    );
    expect(young.filter(Boolean)).toHaveLength(3);
    const unsolicited = [];
    for (const i of [5, 6, 7])
      unsolicited.push(await reply(i, { workspaceId: 'U', unsolicited: true }));
    expect(unsolicited).toEqual([true, true, false]);
    const member = [];
    for (const i of [8, 9, 10, 11, 12])
      member.push(await reply(i, { workspaceId: `W${String(i % 2)}`, senderUserId: 'U1' }));
    expect(member.filter(Boolean)).toHaveLength(4);
  });

  it('sybil accounts and workspaces cannot drain replies, sign-up verification or resets (RH1)', async () => {
    // Re-review probe with production limits: 2 verified accounts, 20 young workspaces, 20
    // replies each (API-key replies are charged to the key creator, so they carry senderUserId).
    const guard = new GuardedMailer(
      { send: () => Promise.resolve() },
      new MemoryQuotaStore(),
      DEFAULT_MAIL_LIMITS,
      silentLogger,
    );
    const send = (extra: Record<string, unknown>, tag = 'ticket_reply', to = 'x@x.example') =>
      guard.send({ to, subject: 's', text: 't', html: 'h', tag, ...extra } as never).then(
        () => true,
        () => false,
      );
    let accepted = 0;
    for (let w = 0; w < 20; w++) {
      const account = `A${String(w % 2)}`;
      for (let i = 0; i < 20; i++) {
        const ok = await send(
          {
            workspaceId: `SYBIL${String(w)}`,
            workspaceYoung: true,
            senderUserId: account,
            accountId: account,
          },
          'ticket_reply',
          `c${String(w)}-${String(i)}@victim.example`,
        );
        if (ok) accepted++;
      }
    }
    // One shared young pool, and at most `replyYoungPerAccountDay` of it per account (FC-M1).
    expect(accepted).toBe(2 * (DEFAULT_MAIL_LIMITS.replyYoungPerAccountDay ?? 0));
    // Another tenant's reply, a new user's verification mail and a reset still go out.
    expect(
      await send(
        { workspaceId: 'MATURE', senderUserId: 'U9', accountId: 'A9' },
        'ticket_reply',
        'k@c.example',
      ),
    ).toBe(true);
    expect(await send({ newAccount: true }, 'verify_email', 'new@user.example')).toBe(true);
    expect(await send({}, 'reset_password', 'old@user.example')).toBe(true);
    // Even mature workspaces cannot push replies into the new-account slice.
    let mature = 0;
    for (let i = 0; i < 400; i++) {
      const ok = await send(
        {
          workspaceId: `M${String(i % 40)}`,
          senderUserId: `U${String(i % 40)}`,
          accountId: `A${String(i % 40)}`,
        },
        'ticket_reply',
        `m${String(i)}@c.example`,
      );
      if (ok) mature++;
    }
    expect(mature).toBeLessThan(400);
    expect(await send({ newAccount: true }, 'verify_email', 'new2@user.example')).toBe(true);
  });
});
