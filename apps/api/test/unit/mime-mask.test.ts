import PostalMime from 'postal-mime';
import { describe, expect, it } from 'vitest';
import { maskDigitsInPlace } from '../../src/infra/privacy/card-mask.js';
import { maskRawMessage } from '../../src/infra/privacy/mime-mask.js';
import { parseMime } from '../../src/modules/inbound/email.js';

/*
 * Raw MIME kept in the IMAP poison quarantine (review M5): card numbers and security codes are
 * masked in place in headers and every part (base64 decoded and re-encoded), and the message
 * still parses for a re-import.
 */

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

function multipart(): string {
  return [
    'From: a@example.com',
    'To: support@example.com',
    'Subject: card 4111 1111 1111 1111 refund',
    'Message-ID: <m1@example.com>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="B1"',
    '',
    'preamble',
    '--B1',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64('Please refund 5555 5555 5555 4444 exp 08/28, CVV: 737. Thanks — Priya'),
    '',
    '--B1',
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    '<p>Card 4111&nbsp;1111&nbsp;1111&nbsp;1111</p>',
    '--B1--',
    '',
  ].join('\r\n');
}

describe('maskRawMessage', () => {
  it('masks headers, base64 and quoted-printable parts, and the message still parses', async () => {
    const r = maskRawMessage(Buffer.from(multipart(), 'latin1'));
    const text = r.raw.toString('latin1');
    expect(r.cards).toBe(3);
    expect(r.cvv).toBe(1);
    expect(text).toContain('Subject: card **** **** **** 1111 refund');
    expect(text).not.toMatch(/4111 1111 1111|4111&nbsp;1111/);
    const parsed = await parseMime(r.raw, 'imap');
    expect(parsed.subject).toBe('card **** **** **** 1111 refund');
    expect(parsed.text).toContain('Please refund **** **** **** 4444 exp 08/28, CVV: ***.');
    expect(parsed.text).toContain('Priya');
    expect(parsed.text).not.toContain('5555');
    expect(parsed.messageId).toBe('m1@example.com');
  });

  it('returns the same buffer when there is nothing to mask', () => {
    const raw = Buffer.from('From: a@example.com\r\nSubject: hi\r\n\r\nOrder 12345 shipped\r\n');
    expect(maskRawMessage(raw).raw).toBe(raw);
  });

  it('masks a single-part plain message and keeps its length', () => {
    const raw = Buffer.from('Subject: x\r\n\r\nmy card 4111111111111111 cvv 123\r\n', 'latin1');
    const r = maskRawMessage(raw);
    expect(r.raw.length).toBe(raw.length);
    expect(r.raw.toString('latin1')).toContain('my card ************1111 cvv ***');
  });

  it('length-preserving masking leaves the last four of a card', () => {
    expect(maskDigitsInPlace('4111-1111-1111-1111 12/27').text).toBe('****-****-****-1111 12/27');
  });
});

/** A card in any spacing or digit form the masking knows. */
const CARD_LEFT = /4111\D{0,6}1111\D{0,6}1111|４１１１/;

async function masked(raw: string) {
  const r = maskRawMessage(Buffer.from(raw, 'latin1'));
  const p = await parseMime(r.raw, 'imap');
  return { r, p, all: `${p.subject}\n${p.text}\n${p.html ?? ''}` };
}

const part = (headers: string, body: string) => `${headers}\r\n\r\n${body}\r\n`;

describe('maskRawMessage: charsets, encodings and structure (re-review 2)', () => {
  it.each([
    [
      'UTF-8 no-break spaces in base64',
      part(
        'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64',
        b64('card 4111 1111 1111 1111'),
      ),
    ],
    [
      'UTF-8 thin spaces in base64',
      part(
        'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64',
        b64('card 4111 1111 1111 1111'),
      ),
    ],
    [
      'full-width digits in base64',
      part(
        'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64',
        b64('card ４１１１ １１１１ １１１１ １１１１'),
      ),
    ],
    [
      'quoted-printable no-break spaces',
      part(
        'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable',
        'card 4111=C2=A01111=C2=A01111=C2=A01111',
      ),
    ],
    [
      'a quoted-printable soft line break inside the number',
      part(
        'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable',
        'card 4111 1111 11=\r\n11 1111',
      ),
    ],
    [
      'a Latin-1 no-break space',
      part(
        'Content-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: 8bit',
        'card 4111 1111 1111 1111',
      ),
    ],
    [
      'UTF-16 (re-encoded as UTF-8)',
      part(
        'Content-Type: text/plain; charset=utf-16le\r\nContent-Transfer-Encoding: base64',
        Buffer.from('card 4111 1111 1111 1111', 'utf16le').toString('base64'),
      ),
    ],
    [
      'an unescaped "<" before the card in raw HTML',
      part('Content-Type: text/html', '<p>total < 500 rupees, card 4111 1111 1111 1111</p>'),
    ],
    [
      'an unquoted boundary with a trailing space',
      `Content-Type: multipart/mixed; boundary=XX ;\r\n\r\n--XX\r\n${part(
        'Content-Type: text/plain\r\nContent-Transfer-Encoding: base64',
        b64('card 4111 1111 1111 1111'),
      )}--XX--\r\n`,
    ],
    [
      'a nested message/rfc822',
      `Content-Type: multipart/mixed; boundary="A"\r\n\r\n--A\r\nContent-Type: message/rfc822\r\n\r\n${part(
        'Subject: inner\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64',
        b64('card 4111 1111 1111 1111'),
      )}--A--\r\n`,
    ],
    [
      'an encoded-word subject split in two words',
      part(
        'Subject: =?UTF-8?Q?card_4111_1111?= =?UTF-8?B?IDExMTEgMTExMQ==?=\r\nContent-Type: text/plain',
        'x',
      ),
    ],
  ])('masks %s, and the message parses', async (_label, raw) => {
    const { r, all } = await masked(raw);
    expect(r.cards).toBe(1);
    expect(all).not.toMatch(CARD_LEFT);
    expect(all).toMatch(/1111|\uFF11{4}/); // the last four stay
  });

  it('keeps the rest of a UTF-8 part byte for byte', async () => {
    const { p } = await masked(
      part(
        'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64',
        b64('Grüße — card 4111 1111 1111 1111, merci'),
      ),
    );
    expect(p.text).toBe('Grüße — card **** **** **** 1111, merci');
  });

  it('says the part is UTF-8 when it had to re-encode it', () => {
    const r = maskRawMessage(
      Buffer.from(
        part(
          'Content-Type: text/plain; charset=utf-16le\r\nContent-Transfer-Encoding: base64',
          Buffer.from('card 4111 1111 1111 1111', 'utf16le').toString('base64'),
        ),
        'latin1',
      ),
    );
    expect(r.raw.toString('latin1')).toContain('charset=utf-8');
  });

  it('masks a card in a text attachment and leaves the attachment intact otherwise', async () => {
    const csv = 'name,card\nPriya,4111 1111 1111 1111\n';
    const raw = `Content-Type: multipart/mixed; boundary="M"\r\n\r\n--M\r\n${part(
      'Content-Type: text/plain',
      'see attached',
    )}--M\r\n${part(
      'Content-Type: application/octet-stream; name="cards.csv"\r\nContent-Disposition: attachment; filename="cards.csv"\r\nContent-Transfer-Encoding: base64',
      b64(csv),
    )}--M--\r\n`;
    const r = maskRawMessage(Buffer.from(raw, 'latin1'));
    expect(r.cards).toBe(1);
    const mail = await PostalMime.parse(r.raw);
    const att = mail.attachments[0]?.content;
    const content =
      typeof att === 'string' ? att : Buffer.from(att ?? new ArrayBuffer(0)).toString('utf8');
    expect(mail.attachments[0]?.filename).toBe('cards.csv');
    expect(content).toBe('name,card\nPriya,**** **** **** 1111\n');
  });

  it('leaves a Message-ID made of digits alone (an identifier, not a card)', () => {
    const raw = Buffer.from('Message-ID: <4111111111111111@mail.example>\r\n\r\nx\r\n', 'latin1');
    expect(maskRawMessage(raw).raw).toBe(raw);
  });

  it('runs in linear time: a base64 body with a long run of spaces, a large HTML part', () => {
    const spaces = Buffer.from(
      `Content-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\n${' '.repeat(100_000)}${b64('card 4111 1111 1111 1111')}\r\n`,
      'latin1',
    );
    let t = performance.now();
    expect(maskRawMessage(spaces).cards).toBe(1);
    expect(performance.now() - t).toBeLessThan(3_000);
    const html = Buffer.from(
      `Content-Type: text/html\r\n\r\n${'<p>4111111111111111</p><a title="1'.repeat(20_000)}`,
      'latin1',
    );
    t = performance.now();
    expect(maskRawMessage(html).cards).toBeGreaterThan(0);
    expect(performance.now() - t).toBeLessThan(3_000);
  });
});
