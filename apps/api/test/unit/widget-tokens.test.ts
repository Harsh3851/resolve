import { createHmac } from 'node:crypto';
import { updateWidgetSettingsRequestSchema, widgetOriginSchema } from '@resolve/shared';
import { describe, expect, it } from 'vitest';
import { workspaceOfKey } from '../../src/modules/widget/service.js';
import { verifyIdentitySignature, VisitorTokens } from '../../src/modules/widget/tokens.js';

const WS = '01JDZ8Q6V3C2M4X7Y9B0N1P2R3';
const VID = '01JDZ8Q6V3C2M4X7Y9B0N1P2R4';
const claims = { ws: WS, vid: VID, kv: 1, tv: 1, o: 'https://shop.example' };
const NOW = Date.UTC(2026, 10, 30, 12);

describe('widget visitor tokens', () => {
  const tokens = new VisitorTokens(['secret-a-0123456789-0123456789-abcdef'], 3_600);

  it('round-trips claims and expires after the TTL', () => {
    const { token, expiresAt } = tokens.sign(claims, NOW);
    expect(expiresAt.getTime()).toBe(NOW + 3_600_000);
    expect(tokens.verify(token, NOW)).toMatchObject(claims);
    expect(tokens.verify(token, NOW + 3_600_000)).toBeNull();
    expect(tokens.verify(token, NOW + 3_600_000, 86_400)).toMatchObject(claims);
    expect(tokens.verify(token, NOW + 3_600_000 + 86_400_000, 86_400)).toBeNull();
  });

  it('rejects tampering, foreign secrets and malformed input', () => {
    const { token } = tokens.sign(claims, NOW);
    const [, payload, sig] = token.split('.');
    const edited = Buffer.from(
      Buffer.from(payload ?? '', 'base64url')
        .toString()
        .replace(VID, WS),
    ).toString('base64url');
    expect(tokens.verify(`v1.${edited}.${sig ?? ''}`, NOW)).toBeNull();
    expect(tokens.verify(`v2.${payload ?? ''}.${sig ?? ''}`, NOW)).toBeNull();
    const other = new VisitorTokens(['secret-b-0123456789-0123456789-abcdef']);
    expect(other.verify(token, NOW)).toBeNull();
    for (const bad of ['', 'v1..', 'v1.e30.' + 'A'.repeat(43), 'x'.repeat(2_000)]) {
      expect(tokens.verify(bad, NOW)).toBeNull();
    }
    // A validly signed payload with wrong field types is still refused.
    const body = `v1.${Buffer.from(JSON.stringify({ ...claims, kv: '1', iat: 0, exp: 9e9 })).toString('base64url')}`;
    const forged = new VisitorTokens(['secret-a-0123456789-0123456789-abcdef']);
    const signed = forged.sign(claims, NOW).token;
    expect(tokens.verify(`${body}.${signed.split('.')[2] ?? ''}`, NOW)).toBeNull();
  });

  it('keeps verifying with the previous secret during rotation', () => {
    const old = new VisitorTokens(['old-secret-0123456789-0123456789-abc']);
    const rotated = new VisitorTokens([
      'new-secret-0123456789-0123456789-abc',
      'old-secret-0123456789-0123456789-abc',
    ]);
    expect(rotated.verify(old.sign(claims, NOW).token, NOW)).toMatchObject(claims);
  });
});

describe('identity signatures and keys', () => {
  it('verifies hex HMAC-SHA256 of email|expires in constant time', () => {
    const exp = 1_800_000_000;
    const sig = createHmac('sha256', 'rs_wis_s')
      .update(`a@b.example|${String(exp)}`)
      .digest('hex');
    expect(verifyIdentitySignature('rs_wis_s', 'a@b.example', sig, exp)).toBe(true);
    expect(verifyIdentitySignature('rs_wis_s', 'a@b.example', sig.toUpperCase(), exp)).toBe(true);
    expect(verifyIdentitySignature('rs_wis_s', 'c@b.example', sig, exp)).toBe(false);
    expect(verifyIdentitySignature('other', 'a@b.example', sig, exp)).toBe(false);
    expect(verifyIdentitySignature('rs_wis_s', 'a@b.example', sig, exp + 1)).toBe(false);
    expect(verifyIdentitySignature('rs_wis_s', 'a@b.example', 'zz', exp)).toBe(false);
    // The bare-email form is no longer accepted.
    const bare = createHmac('sha256', 'rs_wis_s').update('a@b.example').digest('hex');
    expect(verifyIdentitySignature('rs_wis_s', 'a@b.example', bare, exp)).toBe(false);
  });

  it('reads the workspace from a publishable key only when well-formed', () => {
    expect(workspaceOfKey(`rs_pk_${WS}_q3ZbV9k2T1nX0aPpLmR4sQ`)).toBe(WS);
    expect(workspaceOfKey(`rs_pk_${WS}_short`)).toBeNull();
    expect(workspaceOfKey(`rs_sk_${WS}_q3ZbV9k2T1nX0aPpLmR4sQ`)).toBeNull();
  });

  it('normalises allowed origins and refuses anything else', () => {
    expect(widgetOriginSchema.parse('https://Shop.Example:443/')).toBe('https://shop.example');
    expect(widgetOriginSchema.parse('http://localhost:5173')).toBe('http://localhost:5173');
    for (const bad of [
      'http://shop.example',
      'https://shop.example/x',
      'https://*.example.com',
      'https://u:p@shop.example',
      'https://shop.example?q=1',
      'javascript:alert(1)',
      'not a url',
    ]) {
      expect(widgetOriginSchema.safeParse(bad).success).toBe(false);
    }
    const dedup = updateWidgetSettingsRequestSchema.parse({
      allowedOrigins: ['https://a.example', 'https://A.example/'],
    });
    expect(dedup.allowedOrigins).toEqual(['https://a.example']);
  });
});
