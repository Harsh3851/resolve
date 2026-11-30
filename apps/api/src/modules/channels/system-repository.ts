import type { Kysely } from 'kysely';
import type { Database } from '../../infra/mysql/db.js';
import type { Scoped, WorkspaceId } from '../../infra/tenancy/context.js';
import {
  addressFamilyOwnedElsewhere,
  resolveThenEnterTenant,
} from '../../infra/tenancy/system-lookup.js';

/**
 * Pre-workspace channel lookups for inbound mail (ADR-0007): only the declarative lookup runs in
 * an audited system scope; `fn` then runs in the channel's tenant scope, where every query is
 * guarded as usual.
 */
export const channelsSystemRepository = {
  /** Inbound webhook: the secret route key's SHA-256. */
  withRouteKeyHash<T>(
    db: Kysely<Database>,
    hash: Buffer,
    fn: (workspaceId: WorkspaceId) => T,
    requestId?: string,
  ): Promise<Awaited<Scoped<T>> | undefined> {
    return resolveThenEnterTenant(
      db,
      { by: 'channelRouteKeyHash', value: hash, reason: 'inbound webhook channel lookup' },
      fn,
      requestId ? { requestId } : {},
    );
  },

  /** Another workspace first used `<slug>` / `<slug>--*` address keys (RL1). */
  addressFamilyOwnedElsewhere(
    db: Kysely<Database>,
    slug: string,
    workspaceId: string,
  ): Promise<boolean> {
    return addressFamilyOwnedElsewhere(db, slug, workspaceId);
  },

  /** IMAP: the public plus-address key of the shared inbox. */
  withAddressKey<T>(
    db: Kysely<Database>,
    addressKey: string,
    fn: (workspaceId: WorkspaceId) => T,
  ): Promise<Awaited<Scoped<T>> | undefined> {
    return resolveThenEnterTenant(
      db,
      { by: 'channelAddressKey', value: addressKey, reason: 'inbound imap channel routing' },
      fn,
    );
  },
};
