import { domainOf, isRisky, senderLabel, senderRisk } from './sender-risk';

describe('sender risk', () => {
  const trusted = ['acmecorp.com'];

  it('always shows the address next to a display name', () => {
    expect(senderLabel('Stripe Billing', 'x@evil.example')).toBe('Stripe Billing ‹x@evil.example›');
    expect(senderLabel(null, 'x@a.com')).toBe('x@a.com');
    expect(senderLabel('x@a.com', 'x@a.com')).toBe('x@a.com');
  });

  it('flags look-alikes of trusted domains, not the domains themselves', () => {
    expect(senderRisk('ceo@acmecorp.com', trusted).lookalikeOf).toBeNull();
    expect(senderRisk('ceo@acmec0rp.com', trusted).lookalikeOf).toBe('acmecorp.com');
    expect(senderRisk('ceo@acrnecorp.com', trusted).lookalikeOf).toBe('acmecorp.com');
    expect(senderRisk('ceo@acmecorps.com', trusted).lookalikeOf).toBe('acmecorp.com');
    expect(senderRisk('ceo@unrelated.org', trusted).lookalikeOf).toBeNull();
  });

  it('flags punycode and non-Latin domains', () => {
    expect(senderRisk('a@xn--pple-43d.com', []).punycode).toBeTrue();
    expect(senderRisk('a@аpple.com', []).nonAscii).toBeTrue();
    expect(isRisky(senderRisk('a@example.com', []))).toBeFalse();
    expect(domainOf('A@Example.COM')).toBe('example.com');
  });
});
