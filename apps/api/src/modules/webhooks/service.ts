import type {
  CreateWebhookEndpointRequest,
  UpdateWebhookEndpointRequest,
  WebhookDelivery,
  WebhookDeliveryDetail,
  WebhookEndpoint,
  WebhookEndpointWithSecretResponse,
} from '@resolve/shared';
import type { Kysely } from 'kysely';
import mongoose, { type Connection } from 'mongoose';
import type { Logger } from 'pino';
import { AppError } from '../../http/errors.js';
import type { Clock } from '../../infra/clock.js';
import {
  SafeHttpError,
  type SafeHttpClient,
  type SafeHttpResponse,
} from '../../infra/http/safe-http-client.js';
import { ulid } from '../../infra/ids.js';
import { DeferJobError, PermanentJobError, type JobQueue } from '../../infra/jobs/queue.js';
import type { JobContext } from '../../infra/jobs/runner.js';
import type { Mailer } from '../../infra/mail/mailer.js';
import type {
  WebhookAttemptDoc,
  WebhookDeliveryDoc,
} from '../../infra/mongo/models/integrations.js';
import { eventModel, setWebhookFlag, type EventDoc } from '../../infra/mongo/outbox.js';
import { op } from '../../infra/mongo/trusted.js';
import type { Database } from '../../infra/mysql/db.js';
import type { QuotaStore } from '../../infra/quota/quota-store.js';
import { EncryptionUnavailableError, type SecretBox } from '../../infra/security/encryption.js';
import { actorOf, type AuditService } from '../audit/service.js';
import type { TenantContext } from '../context.js';
import type { WorkspacesService } from '../workspaces/service.js';
import { deliveriesRepository, DELIVERY_RETENTION_MS } from './deliveries.js';
import { webhookEventsFor } from './events.js';
import { webhookEndpointsRepository as repo, type WebhookEndpointRow } from './repository.js';
import { newWebhookSecret, signWebhook } from './signing.js';

export const WEBHOOK_DELIVER_JOB = 'webhook.deliver';

/** Delivery policy (ADR-0013, ARCHITECTURE 7.2). */
export interface WebhookLimits {
  /** Attempts per delivery series before it is dead (14: roughly 16 to 32 h). */
  maxAttempts: number;
  /** Request timeout. */
  timeoutMs: number;
  /** Response bytes read. */
  maxResponseBytes: number;
  /** Base and cap of the equal-jitter backoff. */
  backoffBaseMs: number;
  backoffCapMs: number;
  /** Consecutive dead deliveries that disable an endpoint. */
  disableAfterDead: number;
  /** Deliveries of one endpoint in flight at once (a slow receiver holds at most this many). */
  perEndpointConcurrency: number;
  /** Delivery attempts per workspace per minute (beyond: deferred, not dropped). */
  perWorkspacePerMinute: number;
  /** Test pings per endpoint per minute. */
  pingsPerMinute: number;
  /** Endpoints per workspace. */
  maxEndpoints: number;
  /**
   * Pending deliveries per endpoint (Phase 6 review H1). Beyond it new events are dead-lettered
   * (`backlog_full`, redeliverable) and the endpoint is disabled as saturated, owners emailed.
   */
  maxPendingPerEndpoint: number;
  /** How long the previous secret keeps signing after a rotation. */
  rotationOverlapMs: number;
}

export const DEFAULT_WEBHOOK_LIMITS: WebhookLimits = {
  maxAttempts: 14,
  timeoutMs: 10_000,
  maxResponseBytes: 64 * 1024,
  backoffBaseMs: 30_000,
  backoffCapMs: 6 * 3_600_000,
  disableAfterDead: 20,
  perEndpointConcurrency: 2,
  perWorkspacePerMinute: 300,
  pingsPerMinute: 10,
  maxEndpoints: 10,
  maxPendingPerEndpoint: 2_000,
  rotationOverlapMs: 24 * 3_600_000,
};

export interface WebhooksServiceDeps {
  db: Kysely<Database>;
  connection: Connection;
  queue: JobQueue;
  http: SafeHttpClient;
  secrets: SecretBox;
  audit: AuditService;
  quotas: QuotaStore;
  mailer: Mailer;
  workspaces: WorkspacesService;
  clock: Clock;
  logger: Logger;
  limits?: Partial<WebhookLimits>;
  random?: () => number;
}

const secretAad = (id: string) => `webhook_endpoints:${id}:secret`;
const previousAad = (id: string) => `webhook_endpoints:${id}:previous_secret`;
const RETRYABLE_ERRORS = new Set(['timeout', 'network_error', 'dns_failure']);
const MAX_BODY_BYTES = 64 * 1024;

/** Equal-jitter backoff after attempt `n` (1-based): cap = min(capMs, base * 2^n). */
export function retryDelayMs(
  n: number,
  limits: Pick<WebhookLimits, 'backoffBaseMs' | 'backoffCapMs'>,
  random: () => number = Math.random,
): number {
  const cap = Math.min(limits.backoffCapMs, limits.backoffBaseMs * 2 ** n);
  return Math.round(cap / 2 + random() * (cap / 2));
}

/** `Retry-After` (seconds or HTTP date) in ms, or null. */
export function parseRetryAfter(value: string | undefined, now: Date): number | null {
  if (!value) return null;
  if (/^\d{1,9}$/.test(value.trim())) return Number(value.trim()) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - now.getTime());
}

/** A response body excerpt safe to store and show: 512 bytes, control characters removed. */
function snippet(body: Buffer): string | null {
  if (body.length === 0) return null;
  let out = '';
  for (const ch of body.subarray(0, 512).toString('utf8')) {
    const c = ch.codePointAt(0) ?? 0;
    if (c >= 0x20 || c === 0x09 || c === 0x0a) out += c === 0x7f ? '' : ch;
  }
  return out;
}

function toEndpoint(row: WebhookEndpointRow): WebhookEndpoint {
  return {
    id: row.id,
    url: row.url,
    description: row.description,
    events: row.events,
    enabled: row.enabled === 1,
    disabledReason: row.disabled_reason,
    disabledAt: row.disabled_at?.toISOString() ?? null,
    consecutiveFailures: row.consecutive_failures,
    previousSecretExpiresAt:
      row.previous_secret_expires_at && row.previous_secret_enc
        ? row.previous_secret_expires_at.toISOString()
        : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function toDelivery(d: WebhookDeliveryDoc): WebhookDelivery {
  return {
    id: String(d._id),
    endpointId: d.endpointId,
    eventId: d.eventId,
    eventType: d.eventType as WebhookDelivery['eventType'],
    status: d.status,
    attempts: d.attempts,
    nextAttemptAt: d.status === 'pending' ? (d.nextAttemptAt?.toISOString() ?? null) : null,
    lastStatusCode: d.lastStatusCode,
    lastError: d.lastError,
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString(),
  };
}

/**
 * Outbound webhooks (ADR-0013): endpoint management, fan-out of committed events into
 * deliveries, and signed delivery with retries, dead letters and auto-disable. Every request
 * goes through the SafeHttpClient (SSRF guard, no redirects, timeout, response cap).
 */
export class WebhooksService {
  readonly limits: WebhookLimits;
  private readonly random: () => number;

  constructor(private readonly deps: WebhooksServiceDeps) {
    this.limits = { ...DEFAULT_WEBHOOK_LIMITS, ...deps.limits };
    this.random = deps.random ?? Math.random;
  }

  private deliveries(workspaceId: string) {
    return deliveriesRepository(this.deps.connection, workspaceId);
  }

  private now(): Date {
    return this.deps.clock.now();
  }

  // ---------------------------------------------------------------- endpoints

  async list(ctx: TenantContext): Promise<WebhookEndpoint[]> {
    return (await repo.list(this.deps.db, ctx.workspaceId)).map(toEndpoint);
  }

  private async requireEndpoint(ctx: TenantContext, id: string): Promise<WebhookEndpointRow> {
    const row = await repo.find(this.deps.db, ctx.workspaceId, id);
    if (!row) throw AppError.notFound();
    return row;
  }

  /** https only in production; the host must resolve to public addresses only (SSRF). */
  private async checkUrl(url: string): Promise<void> {
    try {
      await this.deps.http.assertPublic(url);
    } catch (err) {
      if (err instanceof SafeHttpError) {
        throw new AppError(400, 'VALIDATION_FAILED', 'Request validation failed', [
          { path: 'body.url', message: err.message },
        ]);
      }
      throw err;
    }
  }

  private encrypt(plaintext: string, aad: string): string {
    try {
      return this.deps.secrets.encrypt(plaintext, aad);
    } catch (err) {
      if (err instanceof EncryptionUnavailableError) {
        throw new AppError(
          503,
          'SERVICE_UNAVAILABLE',
          'Secret storage is not configured on this server',
        );
      }
      throw err;
    }
  }

  async create(
    ctx: TenantContext,
    input: CreateWebhookEndpointRequest,
  ): Promise<WebhookEndpointWithSecretResponse> {
    const ws = ctx.workspaceId;
    if ((await repo.count(this.deps.db, ws)) >= this.limits.maxEndpoints) {
      throw new AppError(409, 'CONFLICT', `At most ${String(this.limits.maxEndpoints)} endpoints`);
    }
    await this.checkUrl(input.url);
    const id = ulid();
    const secret = newWebhookSecret();
    const now = this.now();
    await repo.insert(this.deps.db, {
      id,
      workspace_id: ws,
      url: input.url,
      description: input.description ?? null,
      events: JSON.stringify(input.events),
      secret_enc: this.encrypt(secret, secretAad(id)),
      enabled: 1,
      created_by: ctx.principal.kind === 'user' ? ctx.principal.userId : null,
      created_at: now,
      updated_at: now,
    });
    await setWebhookFlag(this.deps.connection, true);
    await this.auditRecord(ctx, 'webhook.created', id, { url: input.url, events: input.events });
    const row = await this.requireEndpoint(ctx, id);
    return { endpoint: toEndpoint(row), secret };
  }

  async update(
    ctx: TenantContext,
    id: string,
    input: UpdateWebhookEndpointRequest,
  ): Promise<WebhookEndpoint> {
    const row = await this.requireEndpoint(ctx, id);
    if (input.url !== undefined && input.url !== row.url) await this.checkUrl(input.url);
    const now = this.now();
    const enabling = input.enabled === true && row.enabled !== 1;
    await repo.update(this.deps.db, ctx.workspaceId, id, {
      ...(input.url !== undefined ? { url: input.url } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.events !== undefined ? { events: JSON.stringify(input.events) } : {}),
      ...(input.enabled === true
        ? { enabled: 1, disabled_reason: null, disabled_at: null, consecutive_failures: 0 }
        : {}),
      ...(input.enabled === false && row.enabled === 1
        ? { enabled: 0, disabled_reason: 'manual' as const, disabled_at: now }
        : {}),
      updated_at: now,
    });
    await this.refreshFlag(ctx.workspaceId);
    await this.auditRecord(ctx, 'webhook.updated', id, {
      fields: Object.keys(input),
      ...(enabling ? { reenabled: true } : {}),
    });
    return toEndpoint(await this.requireEndpoint(ctx, id));
  }

  async delete(ctx: TenantContext, id: string): Promise<void> {
    await this.requireEndpoint(ctx, id);
    await repo.delete(this.deps.db, ctx.workspaceId, id);
    await this.deliveries(ctx.workspaceId).deleteForEndpoint(id);
    await this.refreshFlag(ctx.workspaceId);
    await this.auditRecord(ctx, 'webhook.deleted', id, {});
  }

  async rotate(ctx: TenantContext, id: string): Promise<WebhookEndpointWithSecretResponse> {
    const row = await this.requireEndpoint(ctx, id);
    const now = this.now();
    const current = this.deps.secrets.decrypt(row.secret_enc, secretAad(id));
    const secret = newWebhookSecret();
    await repo.update(this.deps.db, ctx.workspaceId, id, {
      secret_enc: this.encrypt(secret, secretAad(id)),
      previous_secret_enc: this.encrypt(current, previousAad(id)),
      previous_secret_expires_at: new Date(now.getTime() + this.limits.rotationOverlapMs),
      updated_at: now,
    });
    await this.auditRecord(ctx, 'webhook.rotated', id, {});
    return { endpoint: toEndpoint(await this.requireEndpoint(ctx, id)), secret };
  }

  /** Recomputes the outbox flag: fan-out jobs are only created while an endpoint is enabled. */
  private async refreshFlag(workspaceId: string): Promise<void> {
    const enabled = await repo.listEnabled(this.deps.db, workspaceId);
    await setWebhookFlag(this.deps.connection, enabled.length > 0);
  }

  private async auditRecord(
    ctx: TenantContext,
    action:
      | 'webhook.created'
      | 'webhook.updated'
      | 'webhook.deleted'
      | 'webhook.rotated'
      | 'webhook.redelivered',
    id: string,
    meta: Record<string, unknown>,
  ): Promise<void> {
    await this.deps.audit.record({
      action,
      workspaceId: ctx.workspaceId,
      actor: actorOf(ctx.principal),
      target: { type: 'webhook_endpoint', id },
      meta,
      request: ctx.meta,
    });
  }

  // ---------------------------------------------------------------- deliveries (API)

  async listDeliveries(
    ctx: TenantContext,
    endpointId: string,
    q: {
      status?: WebhookDeliveryDoc['status'] | undefined;
      before?: string | undefined;
      limit: number;
    },
  ): Promise<{ deliveries: WebhookDelivery[]; nextCursor: string | null }> {
    await this.requireEndpoint(ctx, endpointId);
    const rows = await this.deliveries(ctx.workspaceId).list(endpointId, {
      ...(q.status ? { status: q.status } : {}),
      ...(q.before ? { before: q.before } : {}),
      limit: q.limit + 1,
    });
    const page = rows.slice(0, q.limit);
    const last = page.at(-1);
    return {
      deliveries: page.map(toDelivery),
      nextCursor: rows.length > q.limit && last ? String(last._id) : null,
    };
  }

  private detail(row: WebhookEndpointRow, d: WebhookDeliveryDoc): WebhookDeliveryDetail {
    return {
      ...toDelivery(d),
      request: {
        url: row.url,
        headers: {
          'content-type': 'application/json',
          'user-agent': USER_AGENT,
          'x-resolve-event-id': d.eventId,
          'x-resolve-event-type': d.eventType,
          'x-resolve-delivery-id': String(d._id),
          'x-resolve-signature': 't=<unix seconds>,v1=<redacted>',
        },
        body: d.body,
      },
      log: d.log.map((a) => ({ ...a, at: a.at.toISOString() })),
    };
  }

  async getDelivery(
    ctx: TenantContext,
    endpointId: string,
    deliveryId: string,
  ): Promise<WebhookDeliveryDetail> {
    const row = await this.requireEndpoint(ctx, endpointId);
    const d = await this.deliveries(ctx.workspaceId).findForEndpoint(endpointId, deliveryId);
    if (!d) throw AppError.notFound();
    return this.detail(row, d);
  }

  async redeliver(
    ctx: TenantContext,
    endpointId: string,
    deliveryId: string,
  ): Promise<WebhookDeliveryDetail> {
    const row = await this.requireEndpoint(ctx, endpointId);
    const repoD = this.deliveries(ctx.workspaceId);
    const existing = await repoD.findForEndpoint(endpointId, deliveryId);
    if (!existing) throw AppError.notFound();
    if (existing.eventType === 'webhook.ping') {
      throw new AppError(409, 'CONFLICT', 'Test pings cannot be redelivered; send a new one');
    }
    const d = await repoD.restart(deliveryId, endpointId, this.now());
    if (!d) throw new AppError(409, 'CONFLICT', 'The delivery is still in progress');
    await this.enqueueAttempt(ctx.workspaceId, d, this.now());
    await this.auditRecord(ctx, 'webhook.redelivered', endpointId, {
      deliveryId,
      eventId: d.eventId,
    });
    return this.detail(row, d);
  }

  /** One signed `webhook.ping`, sent now (no retries), recorded in the log. */
  async ping(ctx: TenantContext, endpointId: string): Promise<WebhookDeliveryDetail> {
    const row = await this.requireEndpoint(ctx, endpointId);
    const now = this.now();
    const ok = await this.deps.quotas.reserve(
      `wh:ping:${endpointId}`,
      60_000,
      this.limits.pingsPerMinute,
      now.getTime(),
    );
    if (!ok) {
      throw new AppError(429, 'RATE_LIMITED', 'Too many test pings; try again in a minute');
    }
    const eventId = `evt_ping_${new mongoose.Types.ObjectId().toHexString()}`;
    const body = JSON.stringify({
      id: eventId,
      type: 'webhook.ping',
      createdAt: now.toISOString(),
      workspaceId: ctx.workspaceId,
      data: { endpointId },
    });
    const deliveryId = new mongoose.Types.ObjectId();
    const attempt = await this.send(
      row,
      { id: String(deliveryId), eventId, eventType: 'webhook.ping', body },
      1,
    );
    const success =
      attempt.statusCode !== null && attempt.statusCode >= 200 && attempt.statusCode < 300;
    const d = await this.deliveries(ctx.workspaceId).insertPing({
      _id: deliveryId,
      endpointId,
      eventId,
      eventType: 'webhook.ping',
      body,
      status: success ? 'succeeded' : 'failed',
      attempts: 1,
      totalAttempts: 1,
      series: 1,
      nextAttemptAt: null,
      sendingUntil: null,
      lastStatusCode: attempt.statusCode,
      lastError: attempt.error,
      log: [attempt],
      createdAt: now,
      updatedAt: now,
      expiresAt: new Date(now.getTime() + DELIVERY_RETENTION_MS),
    });
    return this.detail(row, d);
  }

  // ---------------------------------------------------------------- fan-out (job)

  /** `webhook.fanout`: turns the committed events in [fromSeq, toSeq] into deliveries. */
  async fanout(workspaceId: string, fromSeq: number, toSeq: number): Promise<number> {
    const endpoints = await repo.listEnabled(this.deps.db, workspaceId);
    if (endpoints.length === 0) return 0;
    const events = await eventModel(this.deps.connection)
      .find({ workspaceId, seq: op({ $gte: fromSeq, $lte: toSeq }) })
      .sort({ seq: 1 })
      .lean<EventDoc[]>()
      .exec();
    const now = this.now();
    let created = 0;
    const pendingCount: Record<string, number> = {};
    for (const event of events) {
      for (const we of webhookEventsFor(event)) {
        const body = JSON.stringify({
          id: we.id,
          type: we.type,
          createdAt: we.createdAt.toISOString(),
          workspaceId,
          data: we.data,
        });
        if (Buffer.byteLength(body) > MAX_BODY_BYTES) continue; // events are capped at 16 KB
        for (const ep of endpoints) {
          if (!ep.events.includes(we.type)) continue;
          const repoD = this.deliveries(workspaceId);
          const pending = (pendingCount[ep.id] ??= await repoD.countPending(ep.id));
          const { delivery, created: isNew } = await repoD.upsert({
            endpointId: ep.id,
            eventId: we.id,
            eventType: we.type,
            body,
            now,
          });
          if (isNew && pending >= this.limits.maxPendingPerEndpoint) {
            // Backlog full: dead-letter the event (redeliverable later) and disable the endpoint
            // as saturated, so one slow receiver cannot grow the shared queue without bound.
            await repoD.deadLetter(String(delivery._id), 'backlog_full', now);
            await this.disable(workspaceId, ep, 'saturated');
            continue;
          }
          if (isNew) pendingCount[ep.id] = pending + 1;
          // Idempotent: the job key is derived from the delivery, series and attempt.
          if (delivery.status === 'pending' && delivery.attempts === 0) {
            await this.enqueueAttempt(workspaceId, delivery, now);
            created++;
          }
        }
      }
    }
    return created;
  }

  private async enqueueAttempt(
    workspaceId: string,
    d: WebhookDeliveryDoc,
    runAt: Date,
    suffix = '',
  ): Promise<void> {
    await this.deps.queue.enqueue({
      type: WEBHOOK_DELIVER_JOB,
      workspaceId,
      payload: { deliveryId: String(d._id), series: d.series },
      priorityClass: 'bulk',
      runAt,
      maxAttempts: 5,
      idempotencyKey: `wh:dlv:${String(d._id)}:${String(d.series)}:${String(d.attempts + 1)}${suffix}`,
    });
  }

  // ---------------------------------------------------------------- delivery (job)

  /** `webhook.deliver`: one attempt of a delivery series. */
  async deliver(job: JobContext, workspaceId: string): Promise<void> {
    const deliveryId =
      typeof job.payload['deliveryId'] === 'string' ? job.payload['deliveryId'] : '';
    const series = typeof job.payload['series'] === 'number' ? job.payload['series'] : 0;
    if (!mongoose.isValidObjectId(deliveryId) || series < 1) {
      throw new PermanentJobError('invalid webhook.deliver payload');
    }
    const repoD = this.deliveries(workspaceId);
    const now = this.now();
    const current = await repoD.find(deliveryId);
    if (current?.status !== 'pending' || current.series !== series) return;
    const endpoint = await repo.find(this.deps.db, workspaceId, current.endpointId);
    if (!endpoint) {
      await repoD.abandon(deliveryId, series, 'endpoint_deleted', now);
      return;
    }
    if (endpoint.enabled !== 1) {
      await repoD.abandon(deliveryId, series, 'endpoint_disabled', now);
      return;
    }
    // Isolation: one slow endpoint holds at most `perEndpointConcurrency` sends, and one
    // workspace at most `perWorkspacePerMinute` attempts; the rest wait instead of piling up.
    const busy =
      (await repoD.countSending(endpoint.id, now)) >= this.limits.perEndpointConcurrency ||
      !(await this.deps.quotas.reserve(
        `wh:rate:${workspaceId}`,
        60_000,
        this.limits.perWorkspacePerMinute,
        now.getTime(),
      ));
    if (busy) {
      // Reschedule THIS job (no new document, no attempt used; Phase 6 review H1).
      const wait = 1_000 + Math.round(this.random() * 4_000);
      throw new DeferJobError(new Date(now.getTime() + wait));
    }
    const claimed = await repoD.claim(deliveryId, series, now, this.limits.timeoutMs + 5_000);
    if (!claimed) return;
    const attemptNo = claimed.attempts + 1;
    const attempt = await this.send(
      endpoint,
      {
        id: deliveryId,
        eventId: claimed.eventId,
        eventType: claimed.eventType,
        body: claimed.body,
      },
      claimed.totalAttempts + 1,
    );
    const at = this.now();
    const code = attempt.statusCode;
    const success = code !== null && code >= 200 && code < 300;
    const retryable =
      !success &&
      (code === null
        ? attempt.error !== null && RETRYABLE_ERRORS.has(attempt.error)
        : code === 408 || code === 429 || code >= 500);
    let status: WebhookDeliveryDoc['status'];
    let nextAttemptAt: Date | null = null;
    if (success) status = 'succeeded';
    else if (retryable && attemptNo < this.limits.maxAttempts) {
      status = 'pending';
      const backoff = retryDelayMs(attemptNo, this.limits, this.random);
      const retryAfter = parseRetryAfter(attempt.retryAfter ?? undefined, at);
      const delay = Math.max(backoff, Math.min(retryAfter ?? 0, this.limits.backoffCapMs));
      nextAttemptAt = new Date(at.getTime() + delay);
    } else if (retryable) status = 'dead';
    else status = 'failed';
    const { retryAfter: _ignored, ...logged } = attempt;
    const updated = await repoD.recordAttempt(
      deliveryId,
      series,
      logged,
      { status, nextAttemptAt },
      at,
    );
    if (!updated) return;
    if (status === 'pending' && nextAttemptAt) {
      await this.enqueueAttempt(workspaceId, updated, nextAttemptAt);
    }
    if (success) {
      await repo.resetFailures(this.deps.db, workspaceId, endpoint.id);
    } else if (code === 410) {
      await this.disable(workspaceId, endpoint, 'gone');
    } else if (status === 'dead') {
      const n = await repo.incrementFailures(this.deps.db, workspaceId, endpoint.id, at);
      if (n >= this.limits.disableAfterDead) await this.disable(workspaceId, endpoint, 'failing');
    }
  }

  /** Disables an endpoint (once), audits it and emails the workspace owners. */
  private async disable(
    workspaceId: string,
    endpoint: WebhookEndpointRow,
    reason: 'gone' | 'failing' | 'saturated',
  ): Promise<void> {
    const now = this.now();
    const stored = reason === 'gone' ? 'gone' : 'failing';
    if (!(await repo.disable(this.deps.db, workspaceId, endpoint.id, stored, now))) return;
    await this.refreshFlag(workspaceId);
    this.deps.logger.warn(
      { workspaceId, endpointId: endpoint.id, reason },
      'webhook endpoint disabled',
    );
    await this.deps.audit.record({
      action: 'webhook.disabled',
      workspaceId,
      actor: { type: 'system' },
      target: { type: 'webhook_endpoint', id: endpoint.id },
      meta: { reason },
    });
    const contacts = await this.deps.workspaces.ownerContacts(workspaceId);
    const host = (() => {
      try {
        return new URL(endpoint.url).host;
      } catch {
        return 'your endpoint';
      }
    })();
    const why =
      reason === 'gone'
        ? 'it answered 410 Gone'
        : reason === 'saturated'
          ? `its backlog reached ${String(this.limits.maxPendingPerEndpoint)} undelivered events (new events were dead-lettered and can be redelivered)`
          : `${String(this.limits.disableAfterDead)} deliveries in a row failed after every retry`;
    for (const to of contacts?.emails ?? []) {
      await this.deps.mailer
        .send({
          to,
          tag: 'security_notice',
          subject: 'A webhook endpoint was disabled',
          text: `The webhook endpoint at ${host} in "${contacts?.name ?? 'your workspace'}" was disabled because ${why}. Fix the receiver, then re-enable it under Settings > Webhooks; failed deliveries can be redelivered from its log.`,
          html: `<p>The webhook endpoint at <b>${escapeHtml(host)}</b> in "${escapeHtml(contacts?.name ?? 'your workspace')}" was disabled because ${escapeHtml(why)}.</p><p>Fix the receiver, then re-enable it under Settings &gt; Webhooks; failed deliveries can be redelivered from its log.</p>`,
          workspaceId,
        })
        .catch((err: unknown) => {
          this.deps.logger.warn({ err, workspaceId }, 'webhook disable notice not sent');
        });
    }
  }

  /** Signs and sends one request through the SafeHttpClient; never throws for HTTP outcomes. */
  private async send(
    endpoint: WebhookEndpointRow,
    d: { id: string; eventId: string; eventType: string; body: string },
    deliveryAttempt: number,
  ): Promise<WebhookAttemptDoc & { retryAfter: string | null }> {
    const at = this.now();
    const secrets = [this.deps.secrets.decrypt(endpoint.secret_enc, secretAad(endpoint.id))];
    if (
      endpoint.previous_secret_enc &&
      endpoint.previous_secret_expires_at &&
      endpoint.previous_secret_expires_at > at
    ) {
      secrets.push(
        this.deps.secrets.decrypt(endpoint.previous_secret_enc, previousAad(endpoint.id)),
      );
    }
    // The signature timestamp is the real send time (receivers compare it with their clock).
    const t = Math.floor(Date.now() / 1000);
    const started = Date.now();
    let res: SafeHttpResponse | null = null;
    let error: string | null = null;
    try {
      res = await this.deps.http.request({
        method: 'POST',
        url: endpoint.url,
        headers: {
          'content-type': 'application/json',
          'user-agent': USER_AGENT,
          'x-resolve-event-id': d.eventId,
          'x-resolve-event-type': d.eventType,
          'x-resolve-delivery-id': d.id,
          'x-resolve-delivery-attempt': String(deliveryAttempt),
          'x-resolve-signature': signWebhook(secrets, t, d.body),
        },
        body: d.body,
        timeoutMs: this.limits.timeoutMs,
        maxResponseBytes: this.limits.maxResponseBytes,
      });
    } catch (err) {
      error = err instanceof SafeHttpError ? err.code : 'network_error';
    }
    return {
      attempt: deliveryAttempt,
      at,
      statusCode: res?.status ?? null,
      durationMs: Date.now() - started,
      error,
      responseSnippet: res ? snippet(res.body) : null,
      retryAfter: res?.headers['retry-after'] ?? null,
    };
  }
}

const USER_AGENT = 'Resolve-Webhooks/1.0';

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${String(c.charCodeAt(0))};`);
}
