/**
 * Phishing signals for a customer address (Phase 3 web review M3). Display names are chosen
 * by the sender, so the UI always shows the address too and flags domains that imitate.
 */
export interface SenderRisk {
  readonly domain: string;
  /** IDN in ASCII form (`xn--`): may render as look-alike letters elsewhere. */
  readonly punycode: boolean;
  /** Letters outside ASCII in the domain (mixed scripts can imitate Latin ones). */
  readonly nonAscii: boolean;
  /** A trusted domain this one closely imitates (one edit, or confusable letters). */
  readonly lookalikeOf: string | null;
}

export function domainOf(email: string): string {
  const at = email.lastIndexOf('@');
  return at >= 0
    ? email
        .slice(at + 1)
        .trim()
        .toLowerCase()
    : '';
}

/** Common substitutions used to imitate a domain: 0/o, 1/l/i, rn/m, vv/w. */
function skeleton(domain: string): string {
  return domain
    .replace(/rn/g, 'm')
    .replace(/vv/g, 'w')
    .replace(/[0]/g, 'o')
    .replace(/[1|i]/g, 'l')
    .replace(/5/g, 's');
}

/** Levenshtein distance, stopping early once it exceeds `max`. */
function distance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const value = Math.min((prev[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
      row.push(value);
      best = Math.min(best, value);
    }
    if (best > max) return max + 1;
    prev = row;
  }
  return prev[b.length] ?? max + 1;
}

/**
 * `trusted` are domains the workspace knows as its own (members' and the channel addresses'
 * domains). Exact matches are fine; near misses are flagged.
 */
export function senderRisk(email: string, trusted: readonly string[]): SenderRisk {
  const domain = domainOf(email);
  const labels = domain.split('.');
  const punycode = labels.some((l) => l.startsWith('xn--'));
  // eslint-disable-next-line no-control-regex -- matching anything outside 7-bit ASCII on purpose.
  const nonAscii = /[^\x00-\x7f]/.test(domain);
  let lookalikeOf: string | null = null;
  for (const own of new Set(trusted.map((d) => d.toLowerCase()))) {
    if (!own || own === domain) continue;
    // One edit on very short domains is too often just another company.
    const nearMiss = own.length >= 6 && distance(own, domain, 1) <= 1;
    if (skeleton(own) === skeleton(domain) || nearMiss) {
      lookalikeOf = own;
      break;
    }
  }
  return { domain, punycode, nonAscii, lookalikeOf };
}

export function isRisky(risk: SenderRisk): boolean {
  return risk.punycode || risk.nonAscii || risk.lookalikeOf !== null;
}

/** "Name ‹email›" with the address always visible; just the address without a name. */
export function senderLabel(name: string | null, email: string): string {
  // A widget visitor's name is self-chosen and unverified: shown defanged and labelled.
  if (isWidgetVisitor(email)) {
    const typed = name?.trim();
    return typed ? `${defang(typed)} (unverified visitor)` : 'Unverified visitor';
  }
  const shown = name?.trim() ?? '';
  return shown && shown.toLowerCase() !== email.toLowerCase() ? `${shown} ‹${email}›` : email;
}

/** Anonymous widget visitors get a placeholder address; their name is whatever they typed. */
export function isWidgetVisitor(email: string): boolean {
  return email.toLowerCase().endsWith('@widget.invalid');
}

/** Makes URLs and domains in a visitor-chosen name inert to read ("evil[.]com", "hxxps"). */
export function defang(name: string): string {
  return name
    .replace(/https?/gi, (m) => m.replace(/t/gi, 'x'))
    .replace(/([a-z0-9])\.(?=[a-z0-9])/gi, '$1[.]');
}
