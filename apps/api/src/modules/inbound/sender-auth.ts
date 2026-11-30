import { getDomain } from 'tldts';
import type { InboundEmail } from './email.js';

/*
 * Sender authentication (review M1, re-review RM2). The From header is attacker-controlled; what
 * we can trust is the verdict our own receiving server recorded: Gmail adds `Authentication-Results:
 * mx.google.com; dkim=pass header.i=@x.com; spf=pass smtp.mailfrom=...; dmarc=pass header.from=x.com`
 * as the TOPMOST such header (headerMap keeps the first, i.e. topmost, value). Providers expose
 * theirs too (SendGrid `SPF`/`dkim` fields, Mailgun `X-Mailgun-Spf`/`X-Mailgun-Dkim-Check-Result`,
 * Postmark `Received-SPF`). A sender is verified when DMARC passes for the From domain itself, or
 * DKIM/SPF pass for a domain aligned with it (relaxed alignment: the same organisational domain
 * per the public suffix list, RFC 7489 3.2). Anything else, including mail without a trusted
 * verdict, is unverified: it may open a ticket, but never continue someone else's conversation.
 */

/** Organisational domain (registrable domain per the PSL, private suffixes included), or null. */
export function organisationalDomain(domain: string | null | undefined): string | null {
  if (!domain) return null;
  const d = domain.trim().toLowerCase().replace(/^@/, '').replace(/\.$/, '');
  if (!/^[a-z0-9.-]+$/.test(d) || !d.includes('.')) return null;
  return getDomain(d, { allowPrivateDomains: true }) ?? null;
}

/** Relaxed DMARC alignment: both domains share one organisational domain. */
export function aligned(domain: string | null | undefined, fromDomain: string): boolean {
  const a = organisationalDomain(domain);
  return a !== null && a === organisationalDomain(fromDomain);
}

const domainOf = (address: string | null | undefined): string | undefined => {
  if (!address) return undefined;
  const at = address.lastIndexOf('@');
  return (at >= 0 ? address.slice(at + 1) : address)
    .trim()
    .toLowerCase()
    .replace(/[>\s]+$/, '');
};

export interface SenderAuthOptions {
  /** authserv-ids whose Authentication-Results we trust (our receiving MTA). */
  trustedAuthservIds: readonly string[];
}

type Token = { kind: 'word'; value: string } | { kind: ';' } | { kind: '=' } | { kind: '/' };

/**
 * RFC 8601 lexer: drops CFWS comments `( ... )` (nested, with quoted-pairs) and keeps quoted
 * strings as literal text, so `;` or `dmarc=pass` inside a comment or a quoted local part (both
 * may echo attacker-chosen envelope data) can never become a separator or a method.
 */
export function tokenizeAuthResults(value: string): Token[] | null {
  const tokens: Token[] = [];
  let word = '';
  let inWord = false;
  const flush = () => {
    if (inWord) tokens.push({ kind: 'word', value: word });
    word = '';
    inWord = false;
  };
  for (let i = 0; i < value.length; i++) {
    const c = value.charAt(i);
    if (c === '(') {
      flush();
      let depth = 1;
      for (i++; i < value.length && depth > 0; i++) {
        const d = value.charAt(i);
        if (d === '\\') i++;
        else if (d === '(') depth++;
        else if (d === ')') depth--;
      }
      if (depth > 0) return null; // unterminated comment
      i--;
    } else if (c === '"') {
      // A quoted string joins the adjacent word (`"a;b"@x` is one value).
      inWord = true;
      let closed = false;
      for (i++; i < value.length; i++) {
        const d = value.charAt(i);
        if (d === '\\') {
          word += value.charAt(++i);
        } else if (d === '"') {
          closed = true;
          break;
        } else {
          word += d;
        }
      }
      if (!closed) return null;
    } else if (c === ';' || c === '=' || c === '/') {
      flush();
      tokens.push({ kind: c });
    } else if (/\s/.test(c)) {
      flush();
    } else {
      word += c;
      inWord = true;
    }
  }
  flush();
  return tokens;
}

export interface AuthMethodResult {
  /** dkim | spf | dmarc | ... (lower case). */
  method: string;
  /** pass | fail | none | ... (lower case). */
  result: string;
  /** `ptype.property` (lower case) -> value, e.g. `header.from` -> `example.com`. */
  props: ReadonlyMap<string, string>;
}

/**
 * Parses an Authentication-Results header (RFC 8601). Returns null unless its authserv-id is one
 * we trust (or the header does not parse); otherwise the method results in order.
 */
export function parseAuthenticationResults(
  value: string,
  trusted: readonly string[],
): AuthMethodResult[] | null {
  const tokens = tokenizeAuthResults(value);
  if (!tokens) return null;
  const first = tokens[0];
  if (first?.kind !== 'word') return null;
  if (!trusted.map((t) => t.toLowerCase()).includes(first.value.toLowerCase())) return null;
  const results: AuthMethodResult[] = [];
  let i = 1;
  // Skip an optional authserv version number up to the first ';'.
  while (i < tokens.length && tokens[i]?.kind !== ';') i++;
  while (i < tokens.length) {
    if (tokens[i]?.kind === ';') {
      i++;
      continue;
    }
    // resinfo: method [ "/" version ] "=" result *( reason / propspec )
    const method = tokens[i];
    if (method?.kind !== 'word') return results; // malformed: stop, keep what parsed
    i++;
    if (tokens[i]?.kind === '/') i += 2;
    if (tokens[i]?.kind !== '=') return results;
    const result = tokens[i + 1];
    if (result?.kind !== 'word') return results;
    i += 2;
    const props = new Map<string, string>();
    while (i < tokens.length && tokens[i]?.kind !== ';') {
      const key = tokens[i];
      const eq = tokens[i + 1];
      const val = tokens[i + 2];
      if (key?.kind === 'word' && eq?.kind === '=' && val?.kind === 'word') {
        const k = key.value.toLowerCase();
        if (!props.has(k)) props.set(k, val.value);
        i += 3;
      } else {
        i++;
      }
    }
    results.push({
      method: method.value.toLowerCase(),
      result: result.value.toLowerCase(),
      props,
    });
  }
  return results;
}

/** Verdict from our MTA's Authentication-Results for this From domain. */
function verifiedByAuthResults(results: readonly AuthMethodResult[], fromDomain: string): boolean {
  for (const r of results) {
    if (r.result !== 'pass') continue;
    if (r.method === 'dmarc') {
      // DMARC passed for the domain the MTA saw in From; it must be OUR parsed From domain.
      if (domainOf(r.props.get('header.from')) === fromDomain) return true;
    } else if (r.method === 'dkim') {
      const d = r.props.get('header.d') ?? domainOf(r.props.get('header.i'));
      if (aligned(d, fromDomain)) return true;
    } else if (r.method === 'spf') {
      if (aligned(domainOf(r.props.get('smtp.mailfrom')), fromDomain)) return true;
    }
  }
  return false;
}

export function isSenderVerified(email: InboundEmail, opts: SenderAuthOptions): boolean {
  const fromDomain = domainOf(email.from?.address);
  if (!fromDomain || !organisationalDomain(fromDomain)) return false;
  const h = email.headers;
  // Authentication-Results is trusted only from our own receiving MTA (Gmail, for IMAP), and only
  // its topmost instance. Through a webhook provider any such header could be the sender's.
  if (email.provider === 'imap') {
    const ar = h.get('authentication-results');
    const results = ar ? parseAuthenticationResults(ar, opts.trustedAuthservIds) : null;
    return results ? verifiedByAuthResults(results, fromDomain) : false;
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
      return dkimOk || (spfOk && aligned(domainOf(h.get('x-mailgun-sender')), fromDomain));
    }
    case 'postmark': {
      // The parser drops Received-SPF when the payload carries more than one (a sender-written
      // copy next to Postmark's own, re-review RL1), so this is Postmark's verdict or nothing.
      const spf = h.get('received-spf') ?? '';
      const env = /envelope-from=<?([^>;\s]+)/i.exec(spf)?.[1];
      return /^pass\b/i.test(spf.trim()) && aligned(domainOf(env), fromDomain);
    }
    default:
      return false;
  }
}
