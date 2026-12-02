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
