import type { ClientSession } from 'mongoose';
import type { JobQueue, JobSpec } from '../../infra/jobs/queue.js';
import { currentScope, runAsSystem, TenantScopeError } from '../../infra/tenancy/context.js';

/**
 * `jobs` is a system collection (ADR-0009), so enqueueing touches it in an audited system
 * scope. The job's workspace must be the caller's own tenant scope: a KB request can only ever
 * queue work for its own workspace.
 */
export const kbJobsSystemRepository = {
  async enqueue(queue: JobQueue, spec: JobSpec, session?: ClientSession): Promise<void> {
    const scope = currentScope();
    if (scope?.kind !== 'tenant' || scope.workspaceId !== spec.workspaceId) {
      throw new TenantScopeError('KB jobs are enqueued from their own tenant scope only');
    }
    await runAsSystem('enqueue KB ingestion job', () => queue.enqueue(spec, session), {
      ...(scope.requestId ? { requestId: scope.requestId } : {}),
    });
  },
};
