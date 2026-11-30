import { hasPermission, type AgentAction, type ApproveActionRequest } from '@resolve/shared';
import type { Connection } from 'mongoose';
import type { Logger } from 'pino';
import { AppError } from '../../http/errors.js';
import type { Clock } from '../../infra/clock.js';
import {
  SafeHttpError,
  signRequest,
  type SafeHttpClient,
} from '../../infra/http/safe-http-client.js';
import type { JobQueue } from '../../infra/jobs/queue.js';
import { runOutboxTransaction, type OutboxTx } from '../../infra/mongo/outbox.js';
import type { WorkspaceId } from '../../infra/tenancy/context.js';
import type { AuditService } from '../audit/service.js';
import { actorOf } from '../audit/service.js';
import type { TenantContext } from '../context.js';
import { sseActorOf, SYSTEM_ACTOR } from '../realtime/publisher.js';
import type { TicketsService } from '../tickets/service.js';
import type { WorkspacesService } from '../workspaces/service.js';
import { actionEvent } from './drafts.js';
import { AI_ACTION_JOB } from './jobs.js';
import { toAction } from './mapping.js';
import type { AgentActionDoc, AiRepository } from './repository.js';
import type { AiSettingsService } from './settings.js';

/*
 * Agent tools with human approval (ARCHITECTURE 9.2). The model only PROPOSES (`proposed`); a
 * member with `agentActions.approve` approves or rejects. Approval and the execution job commit
 * in one outbox transaction, the job runs with the approver's identity (re-checked at execution:
 * a demoted approver's action fails), and every outcome is audited and added to the ticket as an
 * internal note. getOrderStatus calls only the workspace's configured HTTPS endpoint through the
 * SafeHttpClient (allowlisted host, pinned DNS, private ranges blocked, signed request, timeout,
 * size cap). Nothing runs without approval.
 */

const ORDER_RESPONSE_MAX_BYTES = 64 * 1024;
const NOTE_MAX_CHARS = 2_000;

/** Flattens an order-status response into a short, plain-text summary for the internal note. */
export function summariseOrderResponse(body: unknown): string {
  const flat = (v: unknown, prefix: string, out: string[]) => {
    if (out.length >= 20) return;
    if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) {
      out.push(`${prefix || 'value'}: ${String(v)}`);
    } else if (Array.isArray(v)) {
      v.slice(0, 5).forEach((x, i) => {
        flat(x, `${prefix}[${String(i)}]`, out);
      });
    } else if (typeof v === 'object') {
      for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 20)) {
        flat(x, prefix ? `${prefix}.${k}` : k, out);
      }
    }
  };
  const lines: string[] = [];
  flat(body, '', lines);
  // Control characters from tenant data are dropped (newlines and tabs kept).
  return lines
    .join('\n')
    .replace(/\p{Cc}/gu, (c) => (c === '\n' || c === '\t' ? c : ''))
    .slice(0, NOTE_MAX_CHARS);
}

export class ActionService {
  constructor(
    private readonly deps: {
      connection: Connection;
      queue: JobQueue;
      repo: AiRepository;
      settings: AiSettingsService;
      tickets: TicketsService;
      workspaces: WorkspacesService;
      http: SafeHttpClient;
      audit: AuditService;
      clock: Clock;
      logger: Logger;
    },
  ) {}

  private tx<T>(fn: (tx: OutboxTx) => Promise<T>): Promise<T> {
    return runOutboxTransaction(this.deps.connection, this.deps.queue, fn, {
      now: () => this.deps.clock.now(),
    }).then((r) => r.result);
  }

  async list(ws: WorkspaceId, ticketId: string): Promise<AgentAction[]> {
    return (await this.deps.repo.listActions(ws, ticketId, 50)).map(toAction);
  }

  private async pending(ctx: TenantContext, ticketId: string, actionId: string) {
    const detail = await this.deps.tickets.getForWorkspace(ctx.workspaceId, ticketId);
    const action = await this.deps.repo.findAction(ctx.workspaceId, actionId);
    if (action?.ticketId.toString() !== ticketId) throw AppError.notFound('Action not found');
    if (action.status !== 'proposed') {
      throw AppError.withReason(
        409,
        'CONFLICT',
        'ACTION_NOT_PENDING',
        'This action was already decided',
      );
    }
    return { detail, action };
  }

  async approve(
    ctx: TenantContext,
    ticketId: string,
    actionId: string,
    input: ApproveActionRequest,
  ): Promise<AgentAction> {
    const ws = ctx.workspaceId;
    const userId = ctx.principal.kind === 'user' ? ctx.principal.userId : null;
    if (!userId) throw AppError.forbidden('Actions are approved by a signed-in member');
    const { detail, action } = await this.pending(ctx, ticketId, actionId);
    const settings = await this.deps.settings.effective(ws);
    if (!settings.enabled || !settings.toolsEnabled) {
      throw AppError.withReason(
        409,
        'CONFLICT',
        'AI_DISABLED',
        'AI or agent tools are turned off for this workspace',
      );
    }
    if (
      (detail.ticket.unverifiedSender || action.requiresConfirmation) &&
      !input.confirmUnverifiedSender
    ) {
      throw AppError.withReason(
        409,
        'CONFLICT',
        'UNVERIFIED_SENDER_CONFIRMATION_REQUIRED',
        'The sender of this ticket is unverified; confirm explicitly to run the action',
      );
    }
    if (action.tool === 'getOrderStatus' && !(await this.deps.settings.orderToolReady(ws))) {
      throw AppError.withReason(
        409,
        'CONFLICT',
        'TOOL_NOT_CONFIGURED',
        'The order status tool is not configured',
      );
    }
    const now = this.deps.clock.now();
    const approved = await this.tx(async (tx) => {
      const a = await this.deps.repo.transitionAction(
        ws,
        actionId,
        'proposed',
        { status: 'approved', decidedBy: userId, decidedAt: now, updatedAt: now },
        tx.session,
      );
      if (!a) {
        throw AppError.withReason(
          409,
          'CONFLICT',
          'ACTION_NOT_PENDING',
          'This action was already decided',
        );
      }
      tx.enqueue({
        type: AI_ACTION_JOB,
        workspaceId: ws,
        payload: { actionId },
        idempotencyKey: `ai.action:${actionId}`,
        // Tools are not retried blindly (an order lookup that timed out is reported, not repeated).
        maxAttempts: 1,
        ...(ctx.meta.requestId ? { requestId: ctx.meta.requestId } : {}),
      });
      tx.emit('ai.action.changed', actionEvent(a), sseActorOf(ctx.principal));
      return a;
    });
    await this.deps.audit.record({
      action: 'ai.action_approved',
      workspaceId: ws,
      actor: actorOf(ctx.principal),
      target: { type: 'ticket', id: ticketId },
      meta: {
        actionId,
        tool: action.tool,
        unverifiedSenderConfirmed: detail.ticket.unverifiedSender || action.requiresConfirmation,
      },
      request: ctx.meta,
    });
    return toAction(approved);
  }

  async reject(
    ctx: TenantContext,
    ticketId: string,
    actionId: string,
    reason: string,
  ): Promise<AgentAction> {
    const ws = ctx.workspaceId;
    const { action } = await this.pending(ctx, ticketId, actionId);
    const userId = ctx.principal.kind === 'user' ? ctx.principal.userId : null;
    const now = this.deps.clock.now();
    const rejected = await this.tx(async (tx) => {
      const a = await this.deps.repo.transitionAction(
        ws,
        actionId,
        'proposed',
        {
          status: 'rejected',
          rejectReason: reason,
          decidedBy: userId,
          decidedAt: now,
          updatedAt: now,
        },
        tx.session,
      );
      if (!a) {
        throw AppError.withReason(
          409,
          'CONFLICT',
          'ACTION_NOT_PENDING',
          'This action was already decided',
        );
      }
      tx.emit('ai.action.changed', actionEvent(a), sseActorOf(ctx.principal));
      return a;
    });
    await this.deps.audit.record({
      action: 'ai.action_rejected',
      workspaceId: ws,
      actor: actorOf(ctx.principal),
      target: { type: 'ticket', id: ticketId },
      meta: { actionId, tool: action.tool },
      request: ctx.meta,
    });
    return toAction(rejected);
  }

  // ---------------------------------------------------------------- execution (job)

  /** Job body: runs one approved action as its approver. Idempotent on the action status. */
  async execute(ws: WorkspaceId, actionId: string, requestId?: string | null): Promise<void> {
    const now = this.deps.clock.now();
    const claimed = await this.deps.repo.transitionAction(ws, actionId, 'approved', {
      status: 'executing',
      updatedAt: now,
    });
    if (!claimed) return; // not approved (or already running/done): nothing to execute
    const settings = await this.deps.settings.effective(ws);
    if (!settings.enabled || !settings.toolsEnabled) {
      await this.finish(ws, claimed, { ok: false, message: 'AI or agent tools were turned off' });
      return;
    }
    const approver = claimed.decidedBy;
    const role = approver ? await this.deps.workspaces.membershipRole(ws, approver) : undefined;
    if (!approver || !role || !hasPermission(role, 'agentActions.approve')) {
      await this.finish(ws, claimed, {
        ok: false,
        message: 'The approver may no longer approve actions',
      });
      return;
    }
    const ctx: TenantContext = {
      workspaceId: ws,
      principal: {
        kind: 'user',
        userId: approver,
        sessionId: `ai-action:${actionId}`,
        emailVerified: false,
      },
      role,
      meta: { ip: null, userAgent: 'resolve-ai-action', ...(requestId ? { requestId } : {}) },
    };
    let outcome: { ok: boolean; message: string };
    try {
      outcome = { ok: true, message: await this.run(ctx, claimed) };
    } catch (err) {
      outcome = { ok: false, message: this.safeError(err) };
      this.deps.logger.warn(
        { err, workspaceId: ws, actionId, tool: claimed.tool },
        'agent action failed',
      );
    }
    await this.finish(ws, claimed, outcome, ctx);
  }

  private safeError(err: unknown): string {
    if (err instanceof SafeHttpError) return `Endpoint call refused or failed (${err.code})`;
    if (err instanceof AppError) return err.message;
    return 'The action could not be completed';
  }

  private async run(ctx: TenantContext, action: AgentActionDoc): Promise<string> {
    const ticketId = String(action.ticketId);
    const args = action.args;
    switch (action.tool) {
      case 'tagTicket': {
        const detail = await this.deps.tickets.getForWorkspace(ctx.workspaceId, ticketId);
        const add = (Array.isArray(args['tags']) ? args['tags'] : []).filter(
          (x): x is string => typeof x === 'string',
        );
        const tags = [...new Set([...detail.ticket.tags, ...add])].slice(0, 20);
        await this.deps.tickets.update(ctx, ticketId, { tags });
        return `Tags added: ${add.join(', ')}`;
      }
      case 'escalate': {
        const priority = args['priority'] === 'urgent' ? 'urgent' : 'high';
        const reason = typeof args['reason'] === 'string' ? args['reason'].slice(0, 300) : '';
        const detail = await this.deps.tickets.getForWorkspace(ctx.workspaceId, ticketId);
        const tags = [...new Set([...detail.ticket.tags, 'escalated'])].slice(0, 20);
        await this.deps.tickets.update(ctx, ticketId, { priority, tags });
        return `Escalated to ${priority}${reason ? `: ${reason}` : ''}`;
      }
      case 'getOrderStatus': {
        const cfg = await this.deps.settings.orderTool(ctx.workspaceId);
        if (!cfg) {
          throw AppError.withReason(
            409,
            'CONFLICT',
            'TOOL_NOT_CONFIGURED',
            'The order status tool is not configured',
          );
        }
        const orderId = typeof args['orderId'] === 'string' ? args['orderId'] : '';
        const url = new URL(cfg.endpointUrl);
        const body = JSON.stringify({ tool: 'getOrderStatus', orderId });
        const signature = signRequest(
          cfg.signingSecret,
          'POST',
          url,
          body,
          this.deps.clock.now().getTime() / 1000,
        );
        const res = await this.deps.http.request({
          method: 'POST',
          url: cfg.endpointUrl,
          headers: {
            'content-type': 'application/json',
            'x-resolve-signature': signature,
            'x-resolve-tool': 'getOrderStatus',
          },
          body,
          timeoutMs: cfg.timeoutMs,
          maxResponseBytes: ORDER_RESPONSE_MAX_BYTES,
          allowedHosts: [cfg.allowedHost],
        });
        if (!/\bjson\b/i.test(res.headers['content-type'] ?? '')) {
          throw new AppError(502, 'SERVICE_UNAVAILABLE', 'The order endpoint did not return JSON');
        }
        if (res.status < 200 || res.status >= 300) {
          throw new AppError(
            502,
            'SERVICE_UNAVAILABLE',
            `The order endpoint answered ${String(res.status)}`,
          );
        }
        let parsed: unknown;
        try {
          parsed = res.json();
        } catch {
          throw new AppError(502, 'SERVICE_UNAVAILABLE', 'The order endpoint did not return JSON');
        }
        return `Order ${orderId} (from ${cfg.allowedHost}):\n${summariseOrderResponse(parsed)}`;
      }
    }
  }

  private async finish(
    ws: WorkspaceId,
    action: AgentActionDoc,
    outcome: { ok: boolean; message: string },
    ctx?: TenantContext,
  ): Promise<void> {
    const now = this.deps.clock.now();
    const ticketId = String(action.ticketId);
    if (ctx) {
      // The result goes on the ticket as an internal note (never emailed).
      const label = outcome.ok ? 'AI action completed' : 'AI action failed';
      await this.deps.tickets
        .note(ctx, ticketId, {
          text: `${label} (${action.tool}): ${outcome.message}`.slice(0, NOTE_MAX_CHARS),
        })
        .catch((err: unknown) => {
          this.deps.logger.warn({ err, workspaceId: ws }, 'agent action note not added');
        });
    }
    await this.tx(async (tx) => {
      const done = await this.deps.repo.transitionAction(
        ws,
        String(action._id),
        'executing',
        outcome.ok
          ? { status: 'succeeded', result: outcome.message, executedAt: now, updatedAt: now }
          : { status: 'failed', error: outcome.message, executedAt: now, updatedAt: now },
        tx.session,
      );
      if (done) tx.emit('ai.action.changed', actionEvent(done), SYSTEM_ACTOR);
    });
    await this.deps.audit.record({
      action: 'ai.action_executed',
      workspaceId: ws,
      actor: action.decidedBy ? { type: 'user', id: action.decidedBy } : { type: 'system' },
      target: { type: 'ticket', id: ticketId },
      meta: {
        actionId: String(action._id),
        tool: action.tool,
        outcome: outcome.ok ? 'succeeded' : 'failed',
      },
    });
  }
}
