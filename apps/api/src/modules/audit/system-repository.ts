import type { Insertable, Kysely } from 'kysely';
import type { Database } from '../../infra/mysql/db.js';
import type { AuditLogsTable } from '../../infra/mysql/schema.js';
import { runAsSystem } from '../../infra/tenancy/context.js';
import { auditRepository } from './repository.js';

/**
 * Audit appends that cannot go through the tenant guard: account-level events (no workspace)
 * and workspace events recorded from outside that workspace's scope (e.g. signup provisioning
 * a new workspace while the request has no tenant scope yet). Insert only.
 */
export const auditSystemRepository = {
  append(db: Kysely<Database>, row: Insertable<AuditLogsTable>): Promise<void> {
    return runAsSystem(
      row.workspace_id
        ? 'audit append outside the workspace scope'
        : 'audit append (account event)',
      () => auditRepository.insert(db, row),
      row.request_id ? { requestId: row.request_id } : {},
    );
  },
};
