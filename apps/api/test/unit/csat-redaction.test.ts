import { describe, expect, it } from 'vitest';
import {
  redactCsatTokens,
  signCsatToken,
  verifyCsatToken,
} from '../../src/modules/analytics/csat-token.js';
import {
  buildInboundEmail,
  deserialiseInbound,
  parseMime,
  serialiseInbound,
} from '../../src/modules/inbound/email.js';

/*
 * The CSAT survey is threaded into the ticket, so a customer's answer usually quotes it with its
 * signed rating links. The token alone submits a rating, so inbound bodies are redacted before
 * they are stored: no agent can read, click or copy a usable token, however the client quoted,
 * wrapped, encoded or rewrote the link.
 */

const KEY = Buffer.alloc(32, 7);
const NOW = Date.parse('2026-12-02T10:00:00Z');
const token = signCsatToken(KEY, {
  w: '01JABCDEFGHJKMNPQRSTVWXYZ0',
  t: '0123456789abcdef01234567',
  n: 'bm9uY2Utbm9uY2Utbm9uY2U',
  e: Math.floor(NOW / 1000) + 14 * 86_400,
});
const base = `https://resolve.example/csat#token=${token}`;
const links = [5, 4, 3, 2, 1].map((r) => ({ r, url: `${base}&rating=${String(r)}` }));
const surveyText = [
  'Your request "Order arrived damaged" was resolved. How satisfied are you with the help you got?',
  '',
  ...links.map((l) => `(${String(l.r)}/5): ${l.url}`),
  '',
  'Each link works once and expires in 14 days.',
].join('\n');
const surveyHtml = `<p>How satisfied are you?</p><p>${links
  .map((l) => `<a href="${l.url}">(${String(l.r)}/5)</a>`)
  .join(' &middot; ')}</p>`;

/** No substring of `out` is a token that verifies, and the signature is gone. */
function expectNoUsableToken(out: string) {
  expect(out).not.toContain(token);
  expect(out).not.toContain(token.slice(-43));
  for (const candidate of out.match(/v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g) ?? []) {
    expect(verifyCsatToken(KEY, candidate, NOW)).toBeNull();
  }
}

const inbound = (text: string | null, html: string | null) =>
  buildInboundEmail({
    provider: 'postmark',
    messageId: 'reply.1@customer.example',
    inReplyTo: 'survey.1@resolve.example',
    references: ['first@customer.example', 'survey.1@resolve.example'],
    from: { address: 'casey@customer.example', name: 'Casey' },
    to: [{ address: 'support+k7x2.tok@resolve.example', name: '' }],
    cc: [],
    deliveredTo: [],
    subject: 'Re: How did we do? [#42]',
    text,
    html,
    attachments: [],
    headers: new Map(),
  });

describe('CSAT token redaction on inbound mail', () => {
  it('a quoted survey reply (text and HTML) stores no usable token, threading intact', () => {
    const quoted = surveyText
      .split('\n')
      .map((l) => `> ${l}`)
      .join('\n');
    const email = inbound(
      `Still broken, actually.\n\nOn Tue, Support wrote:\n${quoted}`,
      `<p>Still broken, actually.</p><blockquote>${surveyHtml}</blockquote>`,
    );
    expectNoUsableToken(email.text);
    expectNoUsableToken(email.html ?? '');
    expect(email.text).toContain('Still broken, actually.');
    expect(email.text).toContain('> (5/5): https://resolve.example/csat#token=[redacted]&rating=5');
    expect(email.html).toContain(
      'href="https://resolve.example/csat#token=[redacted]&amp;rating=5"',
    );
    expect(email.inReplyTo).toBe('survey.1@resolve.example');
    expect(email.references).toEqual(['first@customer.example', 'survey.1@resolve.example']);
  });

  it('redacts a token the client wrapped across quoted lines', () => {
    const url = links[0]?.url ?? '';
    // Hard-wrapped at 72 columns, every continuation line quoted again.
    const wrapped = (url.match(/.{1,72}/g) ?? []).join('\n> ');
    const email = inbound(`Thanks!\n\n> (5/5): ${wrapped}\n> Each link works once.`, null);
    expectNoUsableToken(email.text);
    expect(email.text).toContain('Thanks!');
  });

  it('redacts percent-encoded links a security gateway rewrote, and bare tokens', () => {
    const safelink = `https://eur01.safelinks.protection.outlook.com/?url=${encodeURIComponent(
      links[1]?.url ?? '',
    )}&data=05%7C01`;
    const text = `See ${safelink}\nand the token on its own: ${token}\nand in a path: /api/v1/csat/${token}`;
    const email = inbound(text, `<p><a href="${safelink}">rate</a></p>`);
    expectNoUsableToken(email.text);
    expectNoUsableToken(email.html ?? '');
  });

  it('redacts quoted-printable mail whose soft line breaks split the token (IMAP path)', async () => {
    const html = `<p>Still broken.</p><blockquote>${surveyHtml}</blockquote>`;
    // Quoted-printable: `=` escaped as =3D, soft breaks (`=\r\n`) every 70 characters.
    const qp = (html.replace(/=/g, '=3D').match(/.{1,70}/g) ?? []).join('=\r\n');
    const raw = [
      'From: Casey <casey@customer.example>',
      'To: support+k7x2.tok@resolve.example',
      'Subject: Re: How did we do?',
      'Message-ID: <reply.2@customer.example>',
      'In-Reply-To: <survey.1@resolve.example>',
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      qp,
      '',
    ].join('\r\n');
    const email = await parseMime(raw, 'imap');
    expectNoUsableToken(email.html ?? '');
    expectNoUsableToken(email.text);
    expect(email.inReplyTo).toBe('survey.1@resolve.example');
  });

  it('redacts mail quarantined before the fix when it is released', () => {
    const stored = serialiseInbound(inbound('ok', null), 1_000_000) ?? '';
    const legacy = JSON.stringify({
      ...(JSON.parse(stored) as object),
      text: `> ${links[0]?.url ?? ''}`,
      html: `<a href="${links[0]?.url ?? ''}">5</a>`,
    });
    const released = deserialiseInbound(legacy);
    expectNoUsableToken(released?.text ?? '');
    expectNoUsableToken(released?.html ?? '');
  });

  it('leaves ordinary text alone', () => {
    const plain = [
      'Version v1.2.3 broke the export; see https://example.com/docs#token=abc (our docs).',
      'Build id v1.abc.def and https://resolve.example/csat without a token.',
    ].join('\n');
    expect(redactCsatTokens(plain)).toBe(plain);
    expect(inbound(plain, null).text).toBe(plain);
  });
});
