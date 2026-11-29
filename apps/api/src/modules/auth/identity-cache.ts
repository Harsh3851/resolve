import type { Role } from '@resolve/shared';
import type { SystemEvent } from '../../infra/mongo/system-events.js';
import { TtlCache } from '../../infra/ttl-cache.js';

/** Per-request lookups cached for 30 s (ARCHITECTURE 4.1), evicted cluster-wide by system events. */
export const IDENTITY_CACHE_TTL_MS = 30_000;

export interface CachedUser {
  disabled: boolean;
  emailVerified: boolean;
}

export interface CachedApiKey {
  keyId: string;
  workspaceId: string;
  scopes: readonly string[];
}

export class IdentityCache {
  readonly users: TtlCache<CachedUser>;
  /** familyId -> active? */
  readonly sessions: TtlCache<{ userId: string; active: boolean }>;
  /** `${workspaceId}:${userId}` -> role (only positive results are cached). */
  readonly memberships: TtlCache<{ role: Role }>;
  /** key hash (hex) -> key (only active keys are cached). */
  readonly apiKeys: TtlCache<CachedApiKey>;

  constructor(ttlMs = IDENTITY_CACHE_TTL_MS) {
    this.users = new TtlCache(ttlMs);
    this.sessions = new TtlCache(ttlMs);
    this.memberships = new TtlCache(ttlMs);
    this.apiKeys = new TtlCache(ttlMs);
  }

  private generation = 0;

  /**
   * Bumped by every applied event. Readers capture it before a DB read and cache the result
   * only if it is unchanged, so a read that raced a revocation cannot re-cache stale state
   * after the eviction (review L2).
   */
  get epoch(): number {
    return this.generation;
  }

  static membershipKey(workspaceId: string, userId: string): string {
    return `${workspaceId}:${userId}`;
  }

  /** Applies a system event (local or from another instance). */
  apply(event: SystemEvent): void {
    this.generation++;
    switch (event.type) {
      case 'membership.changed':
        this.memberships.delete(IdentityCache.membershipKey(event.workspaceId, event.userId));
        break;
      case 'user.disabled':
        this.users.delete(event.userId);
        this.sessions.deleteWhere((_k, v) => v.userId === event.userId);
        this.memberships.deleteWhere((k) => k.endsWith(`:${event.userId}`));
        break;
      case 'user.changed':
        this.users.delete(event.userId);
        break;
      case 'sessions.revoked':
        if (event.familyIds === 'all') {
          this.sessions.deleteWhere((_k, v) => v.userId === event.userId);
        } else {
          for (const id of event.familyIds) this.sessions.delete(id);
        }
        this.users.delete(event.userId);
        break;
      case 'workspace.deleted':
        this.memberships.deleteWhere((k) => k.startsWith(`${event.workspaceId}:`));
        this.apiKeys.deleteWhere((_k, v) => v.workspaceId === event.workspaceId);
        break;
      case 'api_key.revoked':
        this.apiKeys.deleteWhere((_k, v) => v.keyId === event.keyId);
        break;
    }
  }
}
