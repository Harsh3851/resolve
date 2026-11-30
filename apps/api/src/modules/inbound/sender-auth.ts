import type { InboundEmail } from './email.js';

/*
 * Sender authentication (review M1). The From header is attacker-controlled; what we can trust is
 * the verdict our own receiving server recorded: Gmail adds `Authentication-Results:
 * mx.google.com; dkim=pass header.i=@x.com; spf=pass smtp.mailfrom=...; dmarc=pass header.from=x.com`
 * as the TOPMOST such header (headerMap keeps the first, i.e. topmost, value). Providers expose
 * theirs too (SendGrid `SPF`/`dkim` fields, Mailgun `X-Mailgun-Spf`/`X-Mailgun-Dkim-Check-Result`,
 * Postmark `Received-SPF`). A sender is verified when DMARC passes, or DKIM/SPF pass for a domain
 * aligned with the From domain. Anything else, including mail without a trusted verdict, is
 * unverified: it may open a ticket, but never continue someone else's conversation.
 */

const aligned = (domain: string | undefined, fromDomain: string): boolean => {
  if (!domain) return false;
  const d = domain.toLowerCase().replace(/^@/, '').replace(/\.$/, '');
  return d === fromDomain || fromDomain.endsWith(`.${d}`) || d.endsWith(`.${fromDomain}`);
};

const domainOf = (address: string | undefined): string | undefined =>
  address?.slice(address.lastIndexOf('@') + 1).toLowerCase();

export interface SenderAuthOptions {
  /** authserv-ids whose Authentication-Results we trust (our receiving MTA). */
  trustedAuthservIds: readonly string[];
}

export function parseAuthenticationResults(
  value: string,
  trusted: readonly string[],
): { dmarc: boolean; dkimDomains: string[]; spfDomain: string | null } | null {
  const [servId, ...parts] = value.split(';');
  const id = servId?.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  if (!trusted.map((t) => t.toLowerCase()).includes(id)) return null;
  let dmarc = false;
  const dkimDomains: string[] = [];
  let spfDomain: string | null = null;
  for (const raw of parts) {
    const p = raw.trim();
    const method = /^(dkim|spf|dmarc)\s*=\s*(\w+)/i.exec(p);
    if (!method?.[1] || method[2]?.toLowerCase() !== 'pass') continue;
    const kind = method[1].toLowerCase();
    if (kind === 'dmarc') dmarc = true;
    if (kind === 'dkim') {
      const d = /header\.(?:d|i)=@?([^\s;]+)/i.exec(p)?.[1];
      if (d) dkimDomains.push(d.slice(d.lastIndexOf('@') + 1));
    }
    if (kind === 'spf') {
      const m = /smtp\.mailfrom=(?:[^@\s;]*@)?([^\s;]+)/i.exec(p)?.[1];
      if (m) spfDomain = m;
    }
  }
  return { dmarc, dkimDomains, spfDomain };
}

export function isSenderVerified(email: InboundEmail, opts: SenderAuthOptions): boolean {
  const fromDomain = domainOf(email.from?.address);
  if (!fromDomain) return false;
  const h = email.headers;
  // Authentication-Results is trusted only from our own receiving MTA (Gmail, for IMAP). Through
  // a webhook provider any such header could have been written by the sender.
  const ar = email.provider === 'imap' ? h.get('authentication-results') : undefined;
  if (ar) {
    const r = parseAuthenticationResults(ar, opts.trustedAuthservIds);
    if (r) {
      return (
        r.dmarc ||
        r.dkimDomains.some((d) => aligned(d, fromDomain)) ||
        aligned(r.spfDomain ?? undefined, fromDomain)
      );
    }
  }
  switch (email.provider) {
    case 'sendgrid': {
      const dkim = h.get('x-sendgrid-dkim') ?? '';
      const dkimOk = [...dkim.matchAll(/@([^\s:}]+)\s*:\s*pass/gi)].some((m) =>
        aligned(m[1], fromDomain),
      );
      const spfOk = /^pass$/i.test((h.get('x-sendgrid-spf') ?? '').trim());
      return dkimOk || (spfOk && aligned(domainOf(h.get('x-sendgrid-envelope-from')), fromDomain));
    }
    case 'mailgun': {
      const dkimOk = /^pass$/i.test((h.get('x-mailgun-dkim-check-result') ?? '').trim());
      const spfOk = /^pass$/i.test((h.get('x-mailgun-spf') ?? '').trim());
      return (
        dkimOk || (spfOk && aligned(domainOf(h.get('x-mailgun-sender') ?? undefined), fromDomain))
      );
    }
    case 'postmark': {
      const spf = h.get('received-spf') ?? '';
      const env = /envelope-from=<?([^>;\s]+)/i.exec(spf)?.[1];
      return /^pass\b/i.test(spf.trim()) && aligned(domainOf(env), fromDomain);
    }
    default:
      return false;
  }
}
