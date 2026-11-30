import { describe, expect, it } from 'vitest';
import { minimisePii, stripQuotesAndSignature } from '../../src/infra/privacy/pii.js';

describe('stripQuotesAndSignature', () => {
  it('drops quoted history, "On ... wrote:" blocks, signatures and mobile footers', () => {
    const text = [
      'My order has not arrived.',
      '> previous message',
      '',
      '-- ',
      'Jane Doe, Acme Ltd',
      'On Mon, 1 Jan 2026, Support <help@x.com> wrote:',
      '> older',
    ].join('\n');
    expect(stripQuotesAndSignature(text)).toBe('My order has not arrived.');
    expect(stripQuotesAndSignature('Thanks!\n\nSent from my iPhone')).toBe('Thanks!');
    expect(stripQuotesAndSignature('Help\n-----Original Message-----\nFrom: x')).toBe('Help');
  });
});

describe('minimisePii', () => {
  it('masks emails, Luhn-valid cards, IBANs, phones and postcodes with typed placeholders', () => {
    const { text, entities } = minimisePii(
      'Mail jane.doe@example.com or JANE.doe@example.com; card 4111 1111 1111 1111; IBAN GB82 WEST 1234 5698 7654 32; call +44 20 7946 0958; ship to SW1A 1AA or 94105-1234, pin code 560001.',
    );
    expect(text).toBe(
      'Mail [EMAIL_1] or [EMAIL_2]; card [CARD_1]; IBAN [IBAN_1]; call [PHONE_1]; ship to [POSTCODE_1] or [POSTCODE_2], pin code [POSTCODE_3].',
    );
    expect(entities.map((e) => e.type)).toEqual([
      'EMAIL',
      'EMAIL',
      'IBAN',
      'CARD',
      'POSTCODE',
      'POSTCODE',
      'POSTCODE',
      'PHONE',
    ]);
  });

  it('reuses the placeholder for a repeated value and keeps the map for re-insertion', () => {
    const { text, entities } = minimisePii('a@b.co wrote to a@b.co');
    expect(text).toBe('[EMAIL_1] wrote to [EMAIL_1]');
    expect(entities).toEqual([{ type: 'EMAIL', placeholder: '[EMAIL_1]', value: 'a@b.co' }]);
  });

  it('leaves non-PII numbers alone (Luhn-invalid cards, invalid IBANs, short codes, error codes)', () => {
    const input =
      'Order 4111 1111 1111 1112, ref GB00 XXXX 0000 0000 0000 00, error 429, version 1.2.3, plan 2026';
    expect(minimisePii(input).text).toContain('4111 1111 1111 1112');
    expect(minimisePii(input).text).toContain('error 429');
    expect(minimisePii(input).text).toContain('version 1.2.3');
  });

  it('handles long runs without "@" and very long inputs (bounded patterns, H4)', () => {
    const text = `${'a'.repeat(200_000)} contact jane@example.com`;
    // Beyond the default bound the tail is dropped before any pattern runs.
    expect(minimisePii(text).text.length).toBeLessThanOrEqual(100_000);
    expect(minimisePii(`${'b'.repeat(50_000)} mail jane@example.com`).text).toContain('[EMAIL_1]');
    expect(minimisePii(`x@y.co ${'c'.repeat(10)}`, 4).text).toBe('x@y.');
  });
});
