import type { AiCallListQuery, AiCallListResponse, TicketAiResponse } from '@resolve/shared';
import { AppError } from '../../http/errors.js';
import { ulid } from '../../infra/ids.js';
import type { JobQueue } from '../../infra/jobs/queue.js';
import type { TenantContext } from '../context.js';
import type { TicketsService } from '../tickets/service.js';
import type { ActionService } from './actions.js';
import type { DraftService } from './drafts.js';
import type { AiGateway } from './gateway.js';
import { draftJob, triageJob } from './jobs.js';
import { toCall } from './mapping.js';
import type { AiRepository } from './repository.js';
import type { AiSettingsService } from './settings.js';
import type { TriageService } from './triage.js';

/** Route-level use cases that span triage, drafts and actions (reads and manual triggers). */
export class AiService {
  constructor(
    private readonly deps: {
      settings: AiSettingsService;
      triage: TriageService;
      drafts: DraftService;
      actions: ActionService;
      gateway: AiGateway;
      repo: AiRepository;
      tickets: TicketsService;
      queue: JobQueue;
    },
  ) {}

  async ticketAi(ctx: TenantContext, ticketId: string): Promise<TicketAiResponse> {
    const ws = ctx.workspaceId;
    const detail = await this.deps.tickets.getForWorkspace(ws, ticketId);
    const [settings, triage, drafts, actions] = await Promise.all([
      this.deps.settings.effective(ws),
      this.deps.triage.get(ws, ticketId),
      this.deps.drafts.list(ws, ticketId),
      this.deps.actions.list(ws, ticketId),
    ]);
    return {
      aiEnabled: settings.enabled,
      aiStatus: detail.ticket.aiStatus,
      triage,
      drafts,
      actions,
    };
  }

  /** AI must be on and the workspace must have quota left before work is queued for a person. */
  private async assertCanQueue(ctx: TenantContext): Promise<void> {
    const settings = await this.deps.settings.effective(ctx.workspaceId);
    if (!settings.enabled) {
      throw AppError.withReason(
        409,
        'CONFLICT',
        'AI_DISABLED',
        'AI is turned off for this workspace',
      );
    }
    if (!(await this.deps.gateway.hasQuota(ctx.workspaceId))) {
      throw new AppError(429, 'QUOTA_EXCEEDED', 'The daily AI quota of this workspace is used up');
    }
  }

  async requestTriage(ctx: TenantContext, ticketId: string): Promise<{ queued: true }> {
    await this.deps.tickets.getForWorkspace(ctx.workspaceId, ticketId);
    await this.assertCanQueue(ctx);
    await this.deps.queue.enqueue({
      ...triageJob(
        ctx.workspaceId,
        { ticketId, messageId: null, auto: false, attempt: 1, slice: 'main' },
        `ai.triage:manual:${ticketId}:${ulid()}`,
      ),
      ...(ctx.meta.requestId ? { requestId: ctx.meta.requestId } : {}),
    });
    return { queued: true };
  }

  async requestDraft(ctx: TenantContext, ticketId: string): Promise<{ queued: true }> {
    const detail = await this.deps.tickets.getForWorkspace(ctx.workspaceId, ticketId);
    if (detail.ticket.mergedIntoId) {
      throw AppError.withReason(
        409,
        'CONFLICT',
        'TICKET_MERGED',
        'This ticket was merged into another one',
      );
    }
    await this.assertCanQueue(ctx);
    await this.deps.queue.enqueue({
      // An explicit request is a "regenerate": it bypasses the response cache.
      ...draftJob(
        ctx.workspaceId,
        { ticketId, auto: false, bypassCache: true, attempt: 1, slice: 'main' },
        `ai.draft:manual:${ticketId}:${ulid()}`,
      ),
      ...(ctx.meta.requestId ? { requestId: ctx.meta.requestId } : {}),
    });
    return { queued: true };
  }

  async listCalls(ctx: TenantContext, q: AiCallListQuery): Promise<AiCallListResponse> {
    const rows = await this.deps.repo.listCalls(ctx.workspaceId, {
      limit: q.limit + 1,
      ...(q.before ? { before: q.before } : {}),
      ...(q.purpose ? { purpose: q.purpose } : {}),
    });
    const page = rows.slice(0, q.limit);
    return {
      calls: page.map(toCall),
      nextBefore: rows.length > q.limit ? (page.at(-1)?._id.toString() ?? null) : null,
    };
  }
}
