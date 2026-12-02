import { CONTRACTS, type PlatformStorageState, type WorkspaceStorage } from '@resolve/shared';
import type { Bind } from '../../http/contract-route.js';
import { AppError } from '../../http/errors.js';
import { tenantContext } from '../../http/middleware/auth.js';
import type { StorageGovernance } from '../../infra/storage/governance.js';
import type { PlatformStorageState as GuardState } from '../../infra/storage/platform-guard.js';
import type { TenantContext } from '../context.js';

/*
 * Storage usage for the web app (release fixes, GET /workspaces/:id/storage): the workspace's own
 * ledger against its tier, the aggregate of the account charged for it (shown to that account
 * only: an admin or co-owner must not learn what the owner stores elsewhere), and the coarse
 * platform state without any platform byte counts. Owners and admins (`workspace.update`).
 */

const PLATFORM_STATE: Readonly<Record<GuardState, PlatformStorageState>> = {
  ok: 'normal',
  admission: 'restricted',
  read_only: 'read_only',
};

export class StorageUsageService {
  constructor(
    private readonly deps: {
      storage: StorageGovernance | null;
      /** Live workspaces where the user holds the owner role. */
      ownedWorkspaceCount: (userId: string) => Promise<number>;
    },
  ) {}

  async view(ctx: TenantContext): Promise<WorkspaceStorage> {
    const storage = this.deps.storage;
    if (!storage) {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Storage accounting is not enabled');
    }
    const usage = await storage.quota.usage(ctx.workspaceId);
    const callerId = ctx.principal.kind === 'user' ? ctx.principal.userId : null;
    const writesAllowed = storage.guard.admits(usage.tier);
    const workspaceLeft = Math.max(0, usage.limitBytes - usage.usedBytes);
    const ownerLeft = usage.owner
      ? Math.max(0, usage.owner.limitBytes - usage.owner.usedBytes)
      : Number.POSITIVE_INFINITY;

    // Only the charged account sees its aggregate; other workspaces are never looked into from
    // this tenant scope (the count comes from the caller's own memberships).
    let owner: WorkspaceStorage['owner'] = null;
    if (usage.owner && callerId !== null && usage.owner.userId === callerId) {
      owner = {
        usedBytes: usage.owner.usedBytes,
        quotaBytes: usage.owner.limitBytes,
        workspaces: await this.deps.ownedWorkspaceCount(callerId),
      };
    }
    return {
      workspace: { usedBytes: usage.usedBytes, quotaBytes: usage.limitBytes, tier: usage.tier },
      owner,
      availableBytes: writesAllowed ? Math.min(workspaceLeft, ownerLeft) : 0,
      platform: { state: PLATFORM_STATE[storage.guard.state], writesAllowed },
      reconciledAt: usage.reconciledAt?.toISOString() ?? null,
    };
  }
}

export function registerStorageUsageRoutes(bind: Bind, service: StorageUsageService): void {
  bind(CONTRACTS.getWorkspaceStorage, [], async (_input, _req, res) => {
    res.json(await service.view(tenantContext(res)));
  });
}
