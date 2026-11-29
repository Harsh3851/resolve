import type { QuotaStore } from '../../infra/quota/quota-store.js';
import { networkPrefix } from '../../infra/security/ip-prefix.js';
import { sha256 } from '../../infra/security/tokens.js';

/** How long a network that signed in successfully stays "known" for that account. */
export const KNOWN_NETWORK_TTL_MS = 60 * 86_400_000;

/**
 * Networks (IPv4 /24, IPv6 /56) from which an account has signed in successfully. The
 * per-account lockout bucket does not apply to them, so an attacker spraying failures from
 * elsewhere cannot lock the owner out of their usual network (Phase 2 review M3); the per
 * IP+email limit still applies everywhere. Keys hold hashes only.
 */
export class KnownNetworks {
  constructor(private readonly store: QuotaStore) {}

  private key(email: string, ip: string | null | undefined): string {
    const account = sha256(email.trim().normalize('NFC').toLowerCase()).toString('hex');
    return `known-net:${account}:${networkPrefix(ip)}`;
  }

  remember(email: string, ip: string | null | undefined): Promise<void> {
    return this.store.mark(this.key(email, ip), KNOWN_NETWORK_TTL_MS);
  }

  isKnown(email: string, ip: string | null | undefined): Promise<boolean> {
    return this.store.has(this.key(email, ip));
  }
}
