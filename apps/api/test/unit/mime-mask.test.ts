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

describe('maskRawMessage: structure, charsets and budget (re-review 3)', () => {
  // Python's email package: '=' * 15 + a 19-digit random number + '=='; this one is Luhn-valid.
  const PY_BOUNDARY = '===============4000000000000000006==';
  const python = (body: string) =>
    [
      'From: a@example.com',
      'Subject: hello',
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${PY_BOUNDARY}"`,
      '',
      `--${PY_BOUNDARY}`,
      'Content-Type: text/plain; charset="utf-8"',
      '',
      body,
      `--${PY_BOUNDARY}`,
      'Content-Type: text/html; charset="utf-8"',
      '',
      `<p>${body}</p>`,
      `--${PY_BOUNDARY}--`,
      '',
    ].join('\r\n');

  it('never masks a Luhn-valid Python boundary: the message is unchanged', () => {
    const raw = Buffer.from(python('Hello, no card here.'), 'latin1');
    expect(maskRawMessage(raw).raw).toBe(raw);
  });

  it('masks a card under a Luhn-valid Python boundary and keeps the structure', async () => {
    const raw = Buffer.from(python('card 4111 1111 1111 1111'), 'latin1');
    const before = await PostalMime.parse(raw);
    const r = maskRawMessage(raw);
    const after = await PostalMime.parse(r.raw);
    expect(r.raw.toString('latin1')).toContain(`boundary="${PY_BOUNDARY}"`);
    expect(after.text?.trim()).toBe('card **** **** **** 1111');
    expect(after.html).toContain('card **** **** **** 1111');
    expect(after.attachments.length).toBe(before.attachments.length);
  });

  it('splits only on exact delimiter lines (a boundary that prefixes another)', async () => {
    const raw = [
      'Content-Type: multipart/mixed; boundary="b1"',
      '',
      '--b1',
      'Content-Type: multipart/alternative; boundary="b1-alt"',
      '',
      '--b1-alt',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      b64('my card 4111 1111 1111 1111'),
      '--b1-alt--',
      '--b1--',
      '',
    ].join('\r\n');
    const { r, p } = await masked(raw);
    expect(r.cards).toBe(1);
    expect(p.text.trim()).toBe('my card **** **** **** 1111');
  });

  it("rewrites the part's own Content-Type charset, not an earlier charset=", () => {
    const raw = Buffer.concat([
      Buffer.from(
        'X-Note: charset=ignored\r\nContent-Type: text/plain; charset=ISO-2022-JP\r\nContent-Transfer-Encoding: 7bit\r\n\r\n',
        'latin1',
      ),
      Buffer.from('\x1b$B$"\x1b(B card 4111 1111 1111 1111', 'latin1'),
    ]);
    const head = maskRawMessage(raw).raw.toString('latin1').split('\r\n\r\n')[0];
    expect(head).toBe(
      'X-Note: charset=ignored\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 7bit',
    );
  });

  it('masks a UTF-16 text attachment in place (the file stays UTF-16)', async () => {
    const csv = Buffer.from('\uFEFFname,card\r\nA,4111111111111111\r\n', 'utf16le');
    const raw = `Content-Type: multipart/mixed; boundary=zz\r\n\r\n--zz\r\n${part(
      'Content-Type: application/vnd.ms-excel; name=a.csv\r\nContent-Disposition: attachment; filename=a.csv\r\nContent-Transfer-Encoding: base64',
      csv.toString('base64'),
    )}--zz--\r\n`;
    const r = maskRawMessage(Buffer.from(raw, 'latin1'));
    expect(r.cards).toBe(1);
    const mail = await PostalMime.parse(r.raw);
    const att = mail.attachments[0]?.content;
    const bytes =
      typeof att === 'string' ? Buffer.from(att) : Buffer.from(att ?? new ArrayBuffer(0));
    expect(bytes.length).toBe(csv.length);
    expect(bytes.subarray(2).toString('utf16le')).toBe('name,card\r\nA,************1111\r\n');
  });

  it('folds a long masked run of encoded words', () => {
    const words = Array.from({ length: 60 }, () => '=?UTF-8?Q?card_4111_1111_1111_1111_?=').join(
      ' ',
    );
    const r = maskRawMessage(Buffer.from(`Subject: ${words}\r\n\r\nx\r\n`, 'latin1'));
    expect(r.cards).toBe(60);
    const lines = r.raw.toString('latin1').split('\r\n');
    expect(Math.max(...lines.map((l) => l.length))).toBeLessThanOrEqual(78);
  });

  it('leaves whole parts past the size cap out of the copy and says so', async () => {
    const card = Array.from({ length: 100 }, () => 'card 4111 1111 1111 1111').join('\r\n');
    const parts = Array.from(
      { length: 5 },
      () => `--P\r\n${part('Content-Type: text/plain', card)}`,
    );
    const raw = `Subject: big\r\nContent-Type: multipart/mixed; boundary=P\r\n\r\n${parts.join('')}--P--\r\n`;
    const r = maskRawMessage(Buffer.from(raw, 'latin1'), { maxBytes: 6_000 });
    expect(r.note).toMatch(/^parts after the first 6000 bytes left out/);
    const text = r.raw.toString('latin1');
    expect(text.startsWith('X-Resolve-Quarantine-Note: parts after')).toBe(true);
    expect(text).not.toMatch(/4111 1111/);
    expect(r.cards).toBe(200); // the two parts that fit, every card in them masked
    const parsed = await parseMime(r.raw, 'imap');
    expect(parsed.subject).toBe('big');
    expect(parsed.text).toContain('card **** **** **** 1111');
  });

  it('keeps only the masked main headers of a single part over the size cap', async () => {
    const body = Array.from({ length: 2_000 }, () => 'card 4111 1111 1111 1111').join('\r\n');
    const raw = `Subject: card 5555 5555 5555 4444\r\nMessage-ID: <big@x>\r\nContent-Type: text/plain\r\n\r\n${body}\r\n`;
    const r = maskRawMessage(Buffer.from(raw, 'latin1'), { maxBytes: 10_000 });
    expect(r.note).toMatch(/^body omitted from this copy: over the 10000-byte/);
    expect(r.raw.toString('latin1')).not.toMatch(/4111 1111|5555 5555/);
    const parsed = await parseMime(r.raw, 'imap');
    expect(parsed.subject).toBe('card **** **** **** 4444');
    expect(parsed.messageId).toBe('big@x');
  });

  it('keeps only the masked main headers once the time budget has passed', async () => {
    let clock = 0;
    const raw = Buffer.from(multipart(), 'latin1');
    // Every budget check advances the clock: the second part starts past the budget.
    const r = maskRawMessage(raw, { budgetMs: 2, now: () => clock++ });
    expect(r.note).toMatch(/^body omitted from this copy/);
    const text = r.raw.toString('latin1');
    expect(text).not.toMatch(/4111|5555/);
    const parsed = await parseMime(r.raw, 'imap');
    expect(parsed.subject).toBe('card **** **** **** 1111 refund');
    expect(parsed.messageId).toBe('m1@example.com');
    expect(parsed.text).toContain('body omitted');
  });
});

describe('maskRawMessage: attachment name parameters', () => {
  const PY_BOUNDARY = '===============4000000000000000006==';
  const withAttachment = (typeLine: string, dispositionLine: string) =>
    [
      'From: a@example.com',
      'Subject: files',
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${PY_BOUNDARY}"`,
      '',
      `--${PY_BOUNDARY}`,
      'Content-Type: text/plain; charset="utf-8"',
      '',
      'see attached',
      `--${PY_BOUNDARY}`,
      typeLine,
      dispositionLine,
      'Content-Transfer-Encoding: base64',
      '',
      b64('a,b\r\n1,2\r\n'),
      `--${PY_BOUNDARY}--`,
      '',
    ].join('\r\n');

  const check = async (raw: string, name: string) => {
    const buf = Buffer.from(raw, 'latin1');
    const before = await PostalMime.parse(buf);
    const r = maskRawMessage(buf);
    const after = await PostalMime.parse(r.raw);
    const text = r.raw.toString('latin1');
    expect(text).toContain(`boundary="${PY_BOUNDARY}"`);
    expect(text).toMatch(/Content-Type: text\/csv; charset=utf-8\b/);
    expect(after.text?.trim()).toBe('see attached');
    expect(after.attachments.map((a) => [a.mimeType, a.content])).toEqual(
      before.attachments.map((a) => [a.mimeType, a.content]),
    );
    expect(after.attachments[0]?.filename).toBe(name);
    expect(r.cards).toBeGreaterThan(0);
    return text;
  };

  it('masks a card in a quoted filename', async () => {
    await check(
      withAttachment(
        'Content-Type: text/csv; charset=utf-8; name="list.csv"',
        'Content-Disposition: attachment; filename="card 4111 1111 1111 1111.csv"',
      ),
      'card **** **** **** 1111.csv',
    );
  });

  it('masks a card in name (and in an RFC 2047 encoded name)', async () => {
    await check(
      withAttachment(
        'Content-Type: text/csv; charset=utf-8; name=4111111111111111.csv',
        'Content-Disposition: attachment',
      ),
      '************1111.csv',
    );
    await check(
      withAttachment(
        `Content-Type: text/csv; charset=utf-8; name="=?UTF-8?B?${b64('Karte 4111 1111 1111 1111.csv')}?="`,
        'Content-Disposition: attachment',
      ),
      'Karte **** **** **** 1111.csv',
    );
  });

  it('masks a card in an RFC 2231 filename*, across its sections', async () => {
    const one = await check(
      withAttachment(
        'Content-Type: text/csv; charset=utf-8',
        "Content-Disposition: attachment; filename*=utf-8''card%204111%201111%201111%201111.csv",
      ),
      'card **** **** **** 1111.csv',
    );
    expect(one).toContain("filename*=utf-8''card%20%2A%2A%2A%2A%20");
    const sections = await check(
      withAttachment(
        'Content-Type: text/csv; charset=utf-8',
        'Content-Disposition: attachment;\r\n filename*0*=utf-8\'\'card%204111%201111;\r\n filename*1=" 1111 1111.csv"',
      ),
      'card **** **** **** 1111.csv',
    );
    expect(sections).not.toMatch(/4111|1111 1111/);
  });

  it('leaves a Luhn-valid Python boundary and every other parameter untouched', () => {
    const raw = Buffer.from(
      withAttachment(
        'Content-Type: text/csv; charset=utf-8; name="list.csv"',
        'Content-Disposition: attachment; filename="list.csv"; size=4000000000000000006',
      ),
      'latin1',
    );
    expect(maskRawMessage(raw).raw).toBe(raw);
  });
});
