import {
  API_KEY_SCOPES,
  type ApiKey,
  type ApiKeyListResponse,
  type CreateApiKeyRequest,
  type CreateApiKeyResponse,
  type ListPageQuery,
} from '@resolve/shared';
import type { Kysely } from 'kysely';
import type { Logger } from 'pino';
import { AppError } from '../../http/errors.js';
import { ulid } from '../../infra/ids.js';
import type { SystemEventBus } from '../../infra/mongo/system-events.js';
import type { Database } from '../../infra/mysql/db.js';
import { withTransaction } from '../../infra/mysql/transactions.js';
import { randomToken, safeEqualBytes, sha256 } from '../../infra/security/tokens.js';
import { runInTenant, toWorkspaceId } from '../../infra/tenancy/context.js';
import { actorOf, type AuditService } from '../audit/service.js';
import type { IdentityCache, CachedApiKey } from '../auth/identity-cache.js';
import { actorUserId, type RequestMeta, type TenantContext } from '../context.js';
import { apiKeysRepository, type ApiKeyRow } from './repository.js';
import { apiKeysSystemRepository } from './system-repository.js';

/** Server keys look like `rs_sk_<43 base64url chars>`; the first 12 characters are displayable. */
export const SERVER_KEY_PREFIX = 'rs_sk_';
const KEY_PATTERN = /^rs_sk_[A-Za-z0-9_-]{43}$/;
const DISPLAY_PREFIX_LENGTH = 12;
/** last_used_at is written at most once a minute per key. */
const TOUCH_INTERVAL_MS = 60_000;

const scopeSet = new Set<string>(API_KEY_SCOPES);

function toApiKey(r: ApiKeyRow): ApiKey {
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    prefix: r.prefix,
    scopes: r.scopes.filter((s): s is ApiKey['scopes'][number] => scopeSet.has(s)),
    createdBy: r.created_by,
    createdAt: r.created_at.toISOString(),
    lastUsedAt: r.last_used_at?.toISOString() ?? null,
    revokedAt: r.revoked_at?.toISOString() ?? null,
  };
}

export function looksLikeApiKey(token: string): boolean {
  return token.startsWith('rs_');
}

export class ApiKeysService {
  private readonly lastTouch = new Map<string, number>();

  constructor(
    private readonly db: Kysely<Database>,
    private readonly audit: AuditService,
    private readonly cache: IdentityCache,
    private readonly events: SystemEventBus,
    private readonly logger: Logger,
  ) {}

  async list(ctx: TenantContext, page: ListPageQuery): Promise<ApiKeyListResponse> {
    const rows = await apiKeysRepository.list(this.db, ctx.workspaceId, {
      limit: page.limit + 1,
      ...(page.before ? { before: page.before } : {}),
    });
    const items = rows.slice(0, page.limit);
    return {
      apiKeys: items.map(toApiKey),
      nextBefore: rows.length > page.limit ? (items.at(-1)?.id ?? null) : null,
    };
  }

  async create(ctx: TenantContext, input: CreateApiKeyRequest): Promise<CreateApiKeyResponse> {
    // A key outlives sessions; an unverified (possibly pre-hijacked) account may not mint one (M1).
    if (ctx.principal.kind !== 'user' || !ctx.principal.emailVerified) {
      throw AppError.withReason(
        403,
        'FORBIDDEN',
        'EMAIL_NOT_VERIFIED',
        'Verify your email address before creating API keys',
      );
    }
    const secret = `${SERVER_KEY_PREFIX}${randomToken()}`;
    const now = new Date();
    const id = ulid();
    const row = {
      id,
      workspace_id: ctx.workspaceId,
      kind: 'server' as const,
      name: input.name,
      prefix: secret.slice(0, DISPLAY_PREFIX_LENGTH),
      key_hash: sha256(secret),
      scopes: JSON.stringify(input.scopes),
      allowed_origins: JSON.stringify([]),
      created_by: actorUserId(ctx),
      created_at: now,
    };
    await withTransaction(this.db, async (trx) => {
      await apiKeysRepository.insert(trx, row);
      await this.audit.record(
        {
          action: 'api_key.created',
          workspaceId: ctx.workspaceId,
          actor: actorOf(ctx.principal),
          target: { type: 'api_key', id },
          meta: { name: input.name, scopes: input.scopes },
          request: ctx.meta,
        },
        trx,
      );
    });
    const stored = await apiKeysRepository.find(this.db, ctx.workspaceId, id);
    if (!stored) throw new Error('api key vanished after insert');
    return { apiKey: toApiKey(stored), secret };
  }

  async revoke(ctx: TenantContext, keyId: string): Promise<void> {
    const revoked = await withTransaction(this.db, async (trx) => {
      const done = await apiKeysRepository.revoke(trx, ctx.workspaceId, keyId, new Date());
      if (done) {
        await this.audit.record(
          {
            action: 'api_key.revoked',
            workspaceId: ctx.workspaceId,
            actor: actorOf(ctx.principal),
            target: { type: 'api_key', id: keyId },
            request: ctx.meta,
          },
          trx,
        );
      }
      return done;
    });
    if (!revoked) {
      const existing = await apiKeysRepository.find(this.db, ctx.workspaceId, keyId);
      if (!existing) throw AppError.notFound('API key not found');
      return; // already revoked: idempotent
    }
    await this.events.publish({ type: 'api_key.revoked', workspaceId: ctx.workspaceId, keyId });
  }

  /** Resolves a presented key; undefined when unknown, malformed or revoked. */
  async authenticate(presented: string): Promise<CachedApiKey | undefined> {
    if (!KEY_PATTERN.test(presented)) return undefined;
    const hash = sha256(presented);
    const cacheKey = hash.toString('hex');
    const cached = this.cache.apiKeys.get(cacheKey);
    if (cached) {
      this.touch(cached);
      return cached;
    }
    const epoch = this.cache.epoch;
    const row = await apiKeysSystemRepository.findByHash(this.db, hash);
    if (!row || row.revoked_at || row.kind !== 'server' || !safeEqualBytes(row.key_hash, hash)) {
      return undefined;
    }
    const key: CachedApiKey = {
      keyId: row.id,
      workspaceId: row.workspace_id,
      scopes: row.scopes.filter((s) => scopeSet.has(s)),
    };
    if (this.cache.epoch === epoch) this.cache.apiKeys.set(cacheKey, key);
    this.touch(key);
    return key;
  }

  private touch(key: CachedApiKey): void {
    const now = Date.now();
    if ((this.lastTouch.get(key.keyId) ?? 0) > now - TOUCH_INTERVAL_MS) return;
    this.lastTouch.set(key.keyId, now);
    const ws = toWorkspaceId(key.workspaceId);
    runInTenant({ workspaceId: ws }, () =>
      apiKeysRepository.touch(this.db, ws, key.keyId, new Date(now)),
    ).catch((err: unknown) => {
      this.logger.warn({ err, keyId: key.keyId }, 'api key last_used_at update failed');
    });
  }

  /**
   * Revokes the keys a departing or demoted member minted in this workspace, inside the
   * caller's transaction and tenant scope, with one audit entry per key (ADR-0017, review M2).
   * Returns the revoked ids; call publishRevoked() after commit.
   */
  async revokeKeysOfMember(
    trx: Kysely<Database>,
    workspaceId: string,
    memberId: string,
    reason: 'member_removed' | 'member_left' | 'member_demoted',
    meta: RequestMeta,
  ): Promise<string[]> {
    const ids = await apiKeysRepository.revokeByCreator(trx, workspaceId, memberId, new Date());
    for (const id of ids) {
      await this.audit.record(
        {
          action: 'api_key.revoked',
          workspaceId,
          actor: { type: 'system' },
          target: { type: 'api_key', id },
          meta: { reason, createdBy: memberId },
          request: meta,
        },
        trx,
      );
    }
    return ids;
  }

  /** Revokes every key a user minted anywhere (password reset, review M1). */
  async revokeAllKeysOfUser(
    trx: Kysely<Database>,
    userId: string,
    meta: RequestMeta,
  ): Promise<{ workspaceId: string; keyId: string }[]> {
    const rows = await apiKeysSystemRepository.revokeAllByCreator(trx, userId, new Date());
    for (const r of rows) {
      await this.audit.record(
        {
          action: 'api_key.revoked',
          workspaceId: r.workspace_id,
          actor: { type: 'system' },
          target: { type: 'api_key', id: r.id },
          meta: { reason: 'password_reset', createdBy: userId },
          request: meta,
        },
        trx,
      );
    }
    return rows.map((r) => ({ workspaceId: r.workspace_id, keyId: r.id }));
  }

  async publishRevoked(keys: readonly { workspaceId: string; keyId: string }[]): Promise<void> {
    for (const k of keys) {
      await this.events.publish({
        type: 'api_key.revoked',
        workspaceId: k.workspaceId,
        keyId: k.keyId,
      });
    }
  }

  /** Revokes every key of a deleted workspace (inside its tenant scope / transaction). */
  async revokeAllForWorkspace(db: Kysely<Database>, workspaceId: string, now: Date): Promise<void> {
    await apiKeysRepository.revokeAll(db, workspaceId, now);
  }
}
