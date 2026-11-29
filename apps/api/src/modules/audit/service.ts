import type { AuditAction, AuditLogQuery, AuditLogResponse } from '@resolve/shared';
import type { Kysely } from 'kysely';
import { ulid } from '../../infra/ids.js';
import type { Database } from '../../infra/mysql/db.js';
import { currentScope } from '../../infra/tenancy/context.js';
import type { Principal, RequestMeta, TenantContext } from '../context.js';
import { auditRepository, toAuditEntry } from './repository.js';
import { auditSystemRepository } from './system-repository.js';

export type AuditActor =
  | { type: 'user'; id: string }
  | { type: 'api_key'; id: string }
  | { type: 'system' }
  | { type: 'anonymous' };

export interface AuditRecord {
  action: AuditAction;
  workspaceId?: string | null;
  actor: AuditActor;
  target?: { type: string; id: string };
  meta?: Record<string, unknown>;
  request?: RequestMeta;
  /** Pre-assigned id and time (entries relayed from the Mongo outbox are idempotent by id). */
  id?: string;
  at?: Date;
}

export function actorOf(principal: Principal): AuditActor {
  return principal.kind === 'user'
    ? { type: 'user', id: principal.userId }
    : { type: 'api_key', id: principal.keyId };
}

export class AuditService {
  constructor(private readonly db: Kysely<Database>) {}

  /**
   * Appends one entry. Pass the transaction executor so the entry commits atomically with the
   * security change it describes. Workspace entries written inside that workspace's tenant
   * scope go through the tenant guard; account-level entries (no workspace) and entries
   * written from another scope use an explicit system scope.
   */
  async record(entry: AuditRecord, executor: Kysely<Database> = this.db): Promise<void> {
    const row = {
      id: entry.id ?? ulid(),
      workspace_id: entry.workspaceId ?? null,
      actor_type: entry.actor.type,
      actor_id: 'id' in entry.actor ? entry.actor.id : null,
      action: entry.action,
      target_type: entry.target?.type ?? null,
      target_id: entry.target?.id ?? null,
      meta: JSON.stringify(entry.meta ?? {}),
      ip: entry.request?.ip ?? null,
      user_agent: entry.request?.userAgent?.slice(0, 255) ?? null,
      request_id: entry.request?.requestId ?? null,
      created_at: entry.at ?? new Date(),
    };
    const scope = currentScope();
    if (row.workspace_id && scope?.kind === 'tenant' && scope.workspaceId === row.workspace_id) {
      await auditRepository.insert(executor, row);
      return;
    }
    await auditSystemRepository.append(executor, row);
  }

  async list(ctx: TenantContext, query: AuditLogQuery): Promise<AuditLogResponse> {
    const rows = await auditRepository.list(this.db, ctx.workspaceId, {
      limit: query.limit + 1,
      ...(query.before ? { before: query.before } : {}),
      ...(query.action ? { action: query.action } : {}),
    });
    const page = rows.slice(0, query.limit);
    return {
      entries: page.map(toAuditEntry),
      nextBefore: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }
}
