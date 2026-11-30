import type { Kysely } from 'kysely';
import type { Database } from '../mysql/db.js';
import {
  callSite,
  runAsSystem,
  runInTenant,
  TenantScopeError,
  toWorkspaceId,
  type Scoped,
  type WorkspaceId,
} from './context.js';

/**
 * Declarative resolution keys. Each names one unique column whose value identifies exactly one
 * workspace: `apiKeyHash` (api_keys.key_hash), `inviteTokenHash` (invites.token_hash),
 * `workspaceSlug` (workspaces.slug, live workspaces only), `channelRouteKeyHash`
 * (channels.route_key_hash: inbound webhooks) and `channelAddressKey` (channels.address_key:
 * IMAP plus-address routing); both channel keys match enabled channels only.
 * `channelAddressFamily` (a slug) finds the FIRST workspace that ever used that slug for address
 * keys (`<slug>` or `<slug>--*`, deleted channels included), so after a slug change nobody else can
 * create look-alike sibling addresses under the old slug (Phase 3 re-review RL1). The helper runs the
 * lookup itself and returns ONLY the workspace id, so no caller code executes in system scope
 * (Phase 0 final check F3). New keys are added here, in reviewed infra code.
 */
export const WORKSPACE_LOOKUP_KEYS = [
  'apiKeyHash',
  'inviteTokenHash',
  'workspaceSlug',
  'channelRouteKeyHash',
  'channelAddressKey',
  'channelAddressFamily',
] as const;
export type WorkspaceLookupKey = (typeof WORKSPACE_LOOKUP_KEYS)[number];

export interface WorkspaceLookup {
  by: WorkspaceLookupKey;
  value: string | Buffer;
  /** Why the request path needs a cross-tenant resolution (audited, >= 3 characters). */
  reason: string;
}

type LookupRow = { workspace_id: string } | undefined;

async function lookupWorkspaceId(
  db: Kysely<Database>,
  l: WorkspaceLookup,
): Promise<string | undefined> {
  // Typed per key so the compiled SQL can only ever be one of the registered selects.
  let row: LookupRow;
  switch (l.by) {
    case 'apiKeyHash':
      if (!Buffer.isBuffer(l.value)) throw new TenantScopeError('apiKeyHash lookup needs a hash');
      row = await db
        .selectFrom('api_keys')
        .select('api_keys.workspace_id')
        .where('api_keys.key_hash', '=', l.value)
        .executeTakeFirst();
      break;
    case 'inviteTokenHash':
      if (!Buffer.isBuffer(l.value))
        throw new TenantScopeError('inviteTokenHash lookup needs a hash');
      row = await db
        .selectFrom('invites')
        .select('invites.workspace_id')
        .where('invites.token_hash', '=', l.value)
        .executeTakeFirst();
      break;
    case 'workspaceSlug':
      if (typeof l.value !== 'string')
        throw new TenantScopeError('workspaceSlug lookup needs a slug');
      row = await db
        .selectFrom('workspaces')
        .select('workspaces.id as workspace_id')
        .where('workspaces.slug', '=', l.value)
        .where('workspaces.deleted_at', 'is', null)
        .executeTakeFirst();
      break;
    case 'channelRouteKeyHash':
      if (!Buffer.isBuffer(l.value))
        throw new TenantScopeError('channelRouteKeyHash lookup needs a hash');
      // Channels of soft-deleted workspaces never receive mail (review L1).
      row = await db
        .selectFrom('channels')
        .innerJoin('workspaces', 'workspaces.id', 'channels.workspace_id')
        .select('channels.workspace_id')
        .where('channels.route_key_hash', '=', l.value)
        .where('channels.enabled', '=', 1)
        .where('workspaces.deleted_at', 'is', null)
        .executeTakeFirst();
      break;
    case 'channelAddressKey':
      if (typeof l.value !== 'string')
        throw new TenantScopeError('channelAddressKey lookup needs a key');
      row = await db
        .selectFrom('channels')
        .innerJoin('workspaces', 'workspaces.id', 'channels.workspace_id')
        .select('channels.workspace_id')
        .where('channels.address_key', '=', l.value)
        .where('channels.enabled', '=', 1)
        .where('workspaces.deleted_at', 'is', null)
        .executeTakeFirst();
      break;
    case 'channelAddressFamily':
      if (typeof l.value !== 'string' || !/^[a-z0-9-]{1,48}$/.test(l.value))
        throw new TenantScopeError('channelAddressFamily lookup needs a slug');
      row = await db
        .selectFrom('channels')
        .select('channels.workspace_id')
        .where((eb) =>
          eb.or([
            eb('channels.address_key', '=', l.value as string),
            eb('channels.address_key', 'like', `${l.value as string}--%`),
          ]),
        )
        .orderBy('channels.created_at', 'asc')
        .orderBy('channels.id', 'asc')
        .executeTakeFirst();
      break;
  }
  return row?.workspace_id;
}

/**
 * The approved way for a request path to find a workspace before one is known (API key hash,
 * invite token, slug). Only the declarative lookup runs in an audited system scope (the audit
 * records the reason and the REAL caller); `fn` then runs in that workspace's tenant scope,
 * where the guards apply as usual. Returns undefined when nothing matches.
 * Lint-restricted to `src/infra/**` and `system-repository.ts` files, like runAsSystem.
 */
export async function resolveThenEnterTenant<T>(
  db: Kysely<Database>,
  lookup: WorkspaceLookup,
  fn: (workspaceId: WorkspaceId) => T,
  options: { requestId?: string; userId?: string } = {},
): Promise<Awaited<Scoped<T>> | undefined> {
  const caller = callSite();
  const found = await runAsSystem(lookup.reason, () => lookupWorkspaceId(db, lookup), {
    caller,
    ...(options.requestId ? { requestId: options.requestId } : {}),
  });
  if (found === undefined) return undefined;
  const workspaceId = toWorkspaceId(found);
  return runInTenant(
    {
      workspaceId,
      ...(options.requestId ? { requestId: options.requestId } : {}),
      ...(options.userId ? { userId: options.userId } : {}),
    },
    () => fn(workspaceId),
  ) as Awaited<Scoped<T>>;
}

/**
 * True when a workspace OTHER than `workspaceId` first used `<slug>` / `<slug>--*` address keys
 * (Phase 3 re-review RL1). Callable from a tenant scope: only the declarative lookup runs in an
 * audited system scope and only a boolean comes back, never the other workspace's id.
 */
export async function addressFamilyOwnedElsewhere(
  db: Kysely<Database>,
  slug: string,
  workspaceId: string,
): Promise<boolean> {
  const caller = callSite();
  const lookup: WorkspaceLookup = {
    by: 'channelAddressFamily',
    value: slug,
    reason: 'channel address key family check',
  };
  const owner = await runAsSystem(lookup.reason, () => lookupWorkspaceId(db, lookup), { caller });
  return owner !== undefined && owner !== workspaceId;
}
