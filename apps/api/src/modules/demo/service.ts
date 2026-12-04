import { isIPv4, isIPv6 } from 'node:net';
import { createHash } from 'node:crypto';
import {
  AI_CONSENT_VERSION,
  TICKET_PRIORITIES,
  type DemoStatusResponse,
  type ErrorReason,
} from '@resolve/shared';
import { ipKeyGenerator } from 'express-rate-limit';
import type { Logger } from 'pino';
import { AppError } from '../../http/errors.js';
import type { Clock } from '../../infra/clock.js';
import { ulid } from '../../infra/ids.js';
import type { JobQueue } from '../../infra/jobs/queue.js';
import type { MailMessage } from '../../infra/mail/mailer.js';
import type { SystemEventBus } from '../../infra/mongo/system-events.js';
import type { MysqlDb } from '../../infra/mysql/db.js';
import { withTransaction } from '../../infra/mysql/transactions.js';
import type { QuotaStore } from '../../infra/quota/quota-store.js';
import { windowEnd } from '../../infra/quota/quota-store.js';
import { runInTenant, toWorkspaceId } from '../../infra/tenancy/context.js';
import type { AiSettingsService } from '../ai/settings.js';
import type { AnalyticsService } from '../analytics/service.js';
import type { AuditService } from '../audit/service.js';
import type { AuthService, IssuedSession } from '../auth/service.js';
import type { RequestMeta, TenantContext } from '../context.js';
import { vectorToBuffer, type EmbeddingProvider } from '../kb/embeddings/provider.js';
import type { SlaService } from '../sla/service.js';
import type { TicketsService } from '../tickets/service.js';
import type { WidgetService } from '../widget/service.js';
import type { WorkspacesService } from '../workspaces/service.js';
import { demoEmail, sessionOfDemoEmail, type DemoLimits } from './config.js';
import type { DemoGate } from './gate.js';
import type { DemoRepository } from './repository.js';
import { buildSeed, DEMO_SLA, fixtureChunks, type SeedMembers } from './seed.js';
import type { DemoSessionDoc, DemoSystemRepository } from './system-repository.js';

/*
 * Demo sessions (Phase 9): create -> provision -> seed -> sign in, and the purge at expiry.
 *
 * Create: abuse limits first (durable counters per client prefix, network and day; refunded if
 * the demo is not created), then a concurrency slot (unique index), then ONE MySQL transaction
 * (three accounts on a reserved `.invalid` domain, the workspace marked `plan = demo`, the
 * memberships, the visitor's session family capped at the expiry), then the Mongo seed and the
 * configuration through the owning services (SLA policy, AI consent, widget). Any failure purges
 * what exists and frees the slot.
 *
 * Purge: an expiry job per session plus a sweeper (expired, stuck and orphaned demos). It is
 * idempotent and runs twice: the first pass deletes everything and frees the slot; a final pass
 * a couple of minutes later deletes whatever a job in flight wrote meanwhile, then the registry
 * entry. Only the append-only audit trail stays (by design).
 */

export const DEMO_EXPIRE_JOB = 'demo.expire';
export const DEMO_SWEEP_JOB = 'demo.sweep';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const MINUTE = 60_000;
/** A session still provisioning after this long crashed mid-way: the sweeper purges it. */
const STALE_PROVISIONING_MS = 5 * MINUTE;
const PURGE_LEASE_MS = 2 * MINUTE;
/** Accounts have no usable password: the stored value is not an argon2 hash (always denied). */
const NO_PASSWORD = '!demo-account-without-password';
const MEMBERS = ['owner', 'agent', 'visitor'] as const;
const DISPLAY_NAMES: Record<(typeof MEMBERS)[number], string> = {
  owner: 'Alex Morgan',
  agent: 'Sam Rivera',
  visitor: 'Demo visitor',
};
export const DEMO_WORKSPACE_NAME = 'Kettle & Co. (demo)';

const hashKey = (v: string) => createHash('sha256').update(v).digest('base64url').slice(0, 16);

/**
 * Abuse buckets of a client address, as for the widget: the client prefix (IPv6 /64, one
 * subscriber; IPv4 /32) and its network (IPv6 /48, IPv4 /24). Keys hold hashes, never addresses.
 */
export function clientBuckets(ip: string): { prefix: string; network: string } {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  const v4 = mapped ?? (isIPv4(ip) ? ip : null);
  if (v4) {
    return {
      prefix: hashKey(`4:${v4}`),
      network: hashKey(`4:${v4.split('.').slice(0, 3).join('.')}`),
    };
  }
  if (isIPv6(ip)) {
    return {
      prefix: hashKey(`6:${ipKeyGenerator(ip, 64)}`),
      network: hashKey(`6:${ipKeyGenerator(ip, 48)}`),
    };
  }
  return { prefix: hashKey(`?:${ip}`), network: hashKey(`?:${ip}`) };
}

export interface DemoServiceDeps {
  limits: DemoLimits;
  clock: Clock;
  db: MysqlDb;
  repo: DemoRepository;
  sys: DemoSystemRepository;
  gate: DemoGate;
  quotas: QuotaStore;
  queue: JobQueue;
  auth: AuthService;
  workspaces: WorkspacesService;
  sla: SlaService;
  aiSettings: AiSettingsService;
  widget: WidgetService;
  analytics: AnalyticsService;
  tickets: TicketsService;
  embeddings: EmbeddingProvider;
  events: SystemEventBus;
  audit: AuditService;
  logger: Logger;
  appBaseUrl: string;
}

export interface CreatedDemo {
  issued: IssuedSession;
  workspaceId: string;
  expiresAt: Date;
  seedMs: number;
}

/** A refused demo start names the limit that was hit, so the client words it correctly. */
type DemoLimitReason = Extract<ErrorReason, `DEMO_LIMIT_${string}`>;
const rateLimited = (reason: DemoLimitReason, message: string) =>
  AppError.withReason(429, 'RATE_LIMITED', reason, message);

export class DemoService {
  private readonly vectorMemo = new Map<string, Buffer>();
  private vectorsInFlight: Promise<Map<string, Buffer>> | null = null;

  constructor(private readonly deps: DemoServiceDeps) {
    deps.gate.onSimulatedMail((session, message) => this.simulateMail(session, message));
  }

  private now(): Date {
    return this.deps.clock.now();
  }

  // ---------------------------------------------------------------- create

  async create(meta: RequestMeta): Promise<CreatedDemo> {
    const { limits, quotas } = this.deps;
    if (!limits.enabled) throw AppError.notFound('The live demo is not available');
    const now = this.now();
    const at = now.getTime();
    const { prefix, network } = clientBuckets(meta.ip ?? 'unknown');
    const taken: { key: string; windowMs: number }[] = [];
    const refund = async () => {
      for (const t of taken.splice(0)) await quotas.refund(t.key, t.windowMs, at);
    };
    const hourly = 'Too many demos from your network this hour; try again later';
    const buckets: {
      key: string;
      windowMs: number;
      limit: number;
      reason: DemoLimitReason;
      message: string;
    }[] = [
      {
        key: `demo:prefix:${prefix}`,
        windowMs: HOUR,
        limit: limits.perPrefixHour,
        reason: 'DEMO_LIMIT_HOUR',
        message: hourly,
      },
      {
        key: `demo:prefix-day:${prefix}`,
        windowMs: DAY,
        limit: limits.perPrefixDay,
        reason: 'DEMO_LIMIT_DAY',
        message: 'Too many demos from your network today; try again tomorrow',
      },
      {
        key: `demo:network:${network}`,
        windowMs: HOUR,
        limit: limits.perNetworkHour,
        reason: 'DEMO_LIMIT_HOUR',
        message: hourly,
      },
      {
        key: 'demo:created',
        windowMs: DAY,
        limit: limits.dailyCreations,
        reason: 'DEMO_LIMIT_PLATFORM_DAY',
        message: 'Today’s live demos are used up; try again tomorrow or create your own workspace',
      },
    ];
    for (const b of buckets) {
      if (!(await quotas.reserve(b.key, b.windowMs, b.limit, at))) {
        await refund();
        // Retry-After is the end of the window that was hit (the hour, or the UTC day).
        throw new DemoRefusal(
          rateLimited(b.reason, b.message),
          Math.max(1, Math.ceil((windowEnd(b.windowMs, at).getTime() - at) / 1000)),
        );
      }
      taken.push(b);
    }

    const sessionId = ulid(at);
    const expiresAt = new Date(at + limits.ttlMs);
    const refusedBy = await this.deps.sys.claimSlot(
      {
        _id: sessionId,
        status: 'provisioning',
        demoWorkspaceId: null,
        ownerUserId: null,
        visitorUserId: null,
        userIds: [],
        clientKey: prefix,
        networkKey: network,
        createdAt: now,
        expiresAt,
        liveAiCalls: 0,
        recordedAiCalls: 0,
        writes: 0,
        kbWrites: 0,
        aiExhaustedAt: null,
        blockedOps: [],
        seedMs: null,
        purgeLockedUntil: null,
        purgedAt: null,
        attempts: 0,
        lastError: null,
      },
      {
        global: limits.maxConcurrent,
        prefix: limits.perPrefixConcurrent,
        network: limits.perNetworkConcurrent,
      },
    );
    if (refusedBy === 'prefix' || refusedBy === 'network') {
      // Fair share (RS-M7): this client (or its network) already holds its share of the slots.
      await refund();
      const earliest = await this.deps.sys.earliestExpiry();
      throw new DemoRefusal(
        rateLimited(
          'DEMO_LIMIT_OPEN',
          'Your network already has live demos open; finish one or try again later',
        ),
        Math.min(3_600, Math.max(30, earliest ? Math.ceil((earliest.getTime() - at) / 1000) : 60)),
      );
    }
    if (refusedBy === 'global') {
      await refund();
      const earliest = await this.deps.sys.earliestExpiry();
      const wait = earliest ? Math.ceil((earliest.getTime() - at) / 1000) : 60;
      throw new DemoRefusal(
        new AppError(
          503,
          'SERVICE_UNAVAILABLE',
          'All live demos are in use right now; try again in a few minutes',
        ),
        Math.min(3_600, Math.max(30, wait)),
      );
    }

    try {
      const started = performance.now();
      const p = await this.provision(sessionId, meta, now, expiresAt);
      await this.seed(sessionId, p.workspaceId, p.members, meta, now);
      const seedMs = Math.round(performance.now() - started);
      await this.deps.sys.update(sessionId, { status: 'active', seedMs });
      this.deps.gate.forget({ demoWorkspaceId: p.workspaceId, userIds: p.userIds });
      await this.deps.queue.enqueueSystem({
        type: DEMO_EXPIRE_JOB,
        workspaceId: null,
        payload: { sessionId },
        runAt: expiresAt,
        priorityClass: 'bulk',
        maxAttempts: 10,
        idempotencyKey: `demo.expire:${sessionId}`,
      });
      await this.deps.audit.record({
        action: 'demo.session_created',
        workspaceId: p.workspaceId,
        actor: { type: 'anonymous' },
        target: { type: 'demo_session', id: sessionId },
        meta: { expiresAt: expiresAt.toISOString(), seedMs },
        request: meta,
      });
      const issued = await this.deps.auth.issue(p.members.visitor, p.family);
      return {
        issued: { ...issued, expiresAt },
        workspaceId: p.workspaceId,
        expiresAt,
        seedMs,
      };
    } catch (err) {
      this.deps.logger.error({ err, sessionId }, 'demo: creation failed; cleaning up');
      await refund();
      try {
        await this.purge(sessionId, 'creation_failed', { final: true });
      } catch (cleanup) {
        this.deps.logger.error(
          { err: cleanup, sessionId },
          'demo: cleanup failed (sweeper retries)',
        );
      }
      throw new DemoRefusal(
        new AppError(503, 'SERVICE_UNAVAILABLE', 'The demo could not be prepared; retry shortly'),
        30,
      );
    }
  }

  /** Accounts, workspace, memberships and the visitor's session: one MySQL transaction. */
  private async provision(sessionId: string, meta: RequestMeta, now: Date, expiresAt: Date) {
    const { auth, workspaces, repo } = this.deps;
    const result = await withTransaction(this.deps.db, async (trx) => {
      const ids = {} as Record<(typeof MEMBERS)[number], string>;
      for (const m of MEMBERS) {
        ids[m] = await auth.insertVerifiedUser(
          trx,
          {
            email: demoEmail(sessionId, m),
            displayName: DISPLAY_NAMES[m],
            passwordHash: NO_PASSWORD,
          },
          now,
        );
      }
      const workspaceId = await workspaces.provision(
        trx,
        ids.owner,
        DEMO_WORKSPACE_NAME,
        meta,
        `demo-${sessionId.slice(-12).toLowerCase()}`,
      );
      await repo.addMember(trx, workspaceId, ids.agent, 'agent', now);
      await repo.addMember(trx, workspaceId, ids.visitor, 'admin', now);
      await repo.markDemo(trx, workspaceId);
      await repo.setLastWorkspace(trx, ids.visitor, workspaceId);
      const family = await auth.startFamily(trx, ids.visitor, meta, now);
      await repo.capRefreshFamily(trx, family.familyId, expiresAt);
      return { workspaceId, ids, family: { ...family, expiresAt } };
    });
    const userIds = [result.ids.owner, result.ids.agent, result.ids.visitor];
    await this.deps.sys.update(sessionId, {
      demoWorkspaceId: result.workspaceId,
      ownerUserId: result.ids.owner,
      visitorUserId: result.ids.visitor,
      userIds,
    });
    this.deps.gate.forget({ demoWorkspaceId: result.workspaceId, userIds });
    return {
      workspaceId: result.workspaceId,
      members: result.ids as SeedMembers,
      userIds,
      family: result.family,
    };
  }

  /**
   * Fixture documents (bulk, idempotent) plus the configuration through the owning services, all
   * in the workspace's tenant scope as its owner. Safe to re-run for the same session.
   */
  async seed(
    sessionId: string,
    workspaceId: string,
    members: SeedMembers,
    meta: RequestMeta,
    now: Date,
  ): Promise<void> {
    const vectors = await this.fixtureVectors();
    const docs = buildSeed({
      sessionId,
      workspaceId,
      now,
      members,
      embeddingModel: this.deps.embeddings.model,
      vectors,
    });
    const ws = toWorkspaceId(workspaceId);
    const ctx: TenantContext = {
      workspaceId: ws,
      principal: {
        kind: 'user',
        userId: members.owner,
        sessionId: `demo-${sessionId}`,
        emailVerified: true,
      },
      role: 'owner',
      meta,
    };
    // The bulk insert and the service calls are independent: run them side by side.
    const configure = runInTenant({ workspaceId: ws, userId: members.owner }, () =>
      Promise.all([
        ...TICKET_PRIORITIES.map((p) => this.deps.sla.upsert(ctx, p, DEMO_SLA[p])),
        this.deps.aiSettings.update(ctx, {
          enabled: true,
          consentVersion: AI_CONSENT_VERSION,
          autoTriage: true,
          draftsEnabled: true,
          toolsEnabled: true,
        }),
        this.deps.widget.updateSettings(ctx, {
          enabled: true,
          allowedOrigins: this.appOrigin(),
          title: 'Kettle & Co. help',
          greeting: 'Hi! Ask us anything about your order.',
          kbSuggestions: true,
        }),
      ]),
    );
    await Promise.all([this.deps.repo.seed(workspaceId, docs), configure]);
    // Jobs last, once the tickets they check exist.
    await runInTenant({ workspaceId: ws, userId: members.owner }, async () => {
      await Promise.all(docs.slaJobs.map((job) => this.deps.queue.enqueue(job)));
      const day = (d: Date) => d.toISOString().slice(0, 10);
      await this.deps.analytics.enqueueRollup(
        workspaceId,
        { from: day(new Date(now.getTime() - 3 * DAY)), to: day(now) },
        `demo:${sessionId}`,
      );
    });
  }

  private appOrigin(): string[] {
    try {
      return [new URL(this.deps.appBaseUrl).origin];
    } catch {
      return [];
    }
  }

  /**
   * Vectors of the fixture chunks: computed once with the configured embeddings provider and
   * cached in Mongo (`demo_fixture_vectors`) and in memory, so seeding never calls the
   * provider again (no Workers AI quota per demo, nothing to wait for after a cold start).
   */
  async fixtureVectors(): Promise<Map<string, Buffer>> {
    const chunks = fixtureChunks();
    if (chunks.every((c) => this.vectorMemo.has(c.hash))) return this.vectorMemo;
    this.vectorsInFlight ??= this.loadVectors(chunks).finally(() => {
      this.vectorsInFlight = null;
    });
    return this.vectorsInFlight;
  }

  private async loadVectors(chunks: { hash: string; text: string }[]) {
    const model = this.deps.embeddings.model;
    const key = (hash: string) => `${model}:${hash}`;
    const stored = await this.deps.sys.vectorsFor(chunks.map((c) => key(c.hash)));
    for (const c of chunks) {
      const v = stored.get(key(c.hash));
      if (v) this.vectorMemo.set(c.hash, v);
    }
    const missing = chunks.filter((c) => !this.vectorMemo.has(c.hash));
    for (let i = 0; i < missing.length; i += 32) {
      const batch = missing.slice(i, i + 32);
      const out = await this.deps.embeddings.embed(
        batch.map((c) => c.text),
        { purpose: 'passage' },
      );
      const fresh = batch.map((c, j) => {
        const v = out[j];
        if (!v) throw new Error('embeddings provider returned too few vectors');
        return { hash: c.hash, embedding: Buffer.from(vectorToBuffer(v)) };
      });
      await this.deps.sys.saveVectors(
        fresh.map((f) => ({ key: key(f.hash), embedding: f.embedding })),
        this.now(),
      );
      for (const f of fresh) this.vectorMemo.set(f.hash, f.embedding);
    }
    return this.vectorMemo;
  }

  /**
   * Background warm-up at start: loads vectors already in the Mongo cache into memory. It never
   * calls the embeddings provider (that would load the local model in every dev/test process);
   * the first demo after a deploy embeds the fixture chunks once and caches them.
   */
  warm(): void {
    if (!this.deps.limits.enabled) return;
    const model = this.deps.embeddings.model;
    const chunks = fixtureChunks();
    this.deps.sys
      .vectorsFor(chunks.map((c) => `${model}:${c.hash}`))
      .then((stored) => {
        for (const c of chunks) {
          const v = stored.get(`${model}:${c.hash}`);
          if (v) this.vectorMemo.set(c.hash, v);
        }
      })
      .catch((err: unknown) => {
        this.deps.logger.warn({ err }, 'demo: fixture vectors not warmed (first demo loads them)');
      });
  }

  // ---------------------------------------------------------------- status

  async status(userId: string): Promise<DemoStatusResponse> {
    if (!this.deps.limits.enabled) throw AppError.notFound('The live demo is not available');
    const session = await this.deps.sys.byUser(userId);
    if (
      !session?.demoWorkspaceId ||
      session.status !== 'active' ||
      session.expiresAt.getTime() <= this.now().getTime()
    ) {
      throw AppError.notFound('This account has no live demo');
    }
    const mails = await this.deps.repo.listMail(session.demoWorkspaceId);
    const { limits } = this.deps;
    return {
      workspaceId: session.demoWorkspaceId,
      expiresAt: session.expiresAt.toISOString(),
      ai: {
        liveCallsLeft: Math.max(0, limits.aiCallsPerDemo - session.liveAiCalls),
        recordedResponses: session.recordedAiCalls,
      },
      writesLeft: Math.max(0, limits.writesPerDemo - session.writes),
      simulatedEmails: mails.map((m) => ({
        to: m.to,
        subject: m.subject,
        kind: m.kind,
        ticketId: m.ticketId,
        at: m.createdAt.toISOString(),
      })),
    };
  }

  // ---------------------------------------------------------------- simulated mail

  /** A demo's outbound mail: recorded, audited and marked on its ticket, never sent. */
  private async simulateMail(session: DemoSessionDoc, message: MailMessage): Promise<void> {
    const ws = session.demoWorkspaceId;
    if (!ws) return;
    const kind =
      message.tag === 'ticket_reply' || message.tag === 'csat_request' ? message.tag : 'other';
    const messageId = message.threading?.messageId ?? null;
    const ticketId = messageId ? await this.deps.repo.ticketOfMail(ws, messageId) : null;
    await this.deps.repo.recordMail({
      workspaceId: ws,
      to: message.to,
      subject: message.subject.slice(0, 300),
      kind,
      ticketId,
      messageId,
      createdAt: this.now(),
    });
    await this.deps.audit.record({
      action: 'demo.mail_simulated',
      workspaceId: ws,
      actor: { type: 'system' },
      ...(ticketId ? { target: { type: 'ticket', id: ticketId } } : {}),
      meta: { kind, sessionId: session._id },
    });
    if (!ticketId || !session.ownerUserId) return;
    const ctx: TenantContext = {
      workspaceId: toWorkspaceId(ws),
      principal: {
        kind: 'user',
        userId: session.ownerUserId,
        sessionId: `demo-${session._id}`,
        emailVerified: true,
      },
      role: 'owner',
      meta: { ip: null, userAgent: null },
    };
    const what = kind === 'csat_request' ? 'satisfaction survey' : 'reply';
    try {
      await runInTenant({ workspaceId: ctx.workspaceId, userId: session.ownerUserId }, () =>
        this.deps.tickets.note(ctx, ticketId, {
          text: `Demo: this ${what} was not emailed. Demo workspaces never send email; the message to ${message.to} was recorded as a simulated send instead.`,
        }),
      );
    } catch (err) {
      // A closed or merged ticket takes no notes; the send is still recorded and audited.
      this.deps.logger.info({ err, ticketId }, 'demo: simulated-send note not added');
    }
  }

  // ---------------------------------------------------------------- purge

  /**
   * Accounts of a session (also when it crashed before recording them) and EVERY workspace those
   * accounts belong to, soft-deleted ones included: whatever a demo account created goes with it
   * (release security RS-H1).
   */
  private async footprint(session: DemoSessionDoc) {
    const userIds = new Set(session.userIds);
    if (userIds.size < MEMBERS.length) {
      for (const m of MEMBERS) {
        const u = await this.deps.auth.findUserByEmail(demoEmail(session._id, m));
        if (u) userIds.add(u.id);
      }
    }
    const workspaces = new Set<string>(session.demoWorkspaceId ? [session.demoWorkspaceId] : []);
    for (const w of await this.deps.sys.workspacesOfUsers([...userIds])) workspaces.add(w);
    return { userIds: [...userIds], workspaceIds: [...workspaces] };
  }

  private async wipe(workspaceIds: readonly string[], userIds: readonly string[]) {
    const { repo, sys, events } = this.deps;
    // Keys and invites the accounts created anywhere are revoked first (defence in depth).
    const keys = await sys.revokeCreatedBy(userIds, this.now());
    // MySQL first: the accounts and sessions die before anything else.
    if (workspaceIds.length === 0) await repo.purgeMysql(null, userIds);
    for (const [i, ws] of workspaceIds.entries()) {
      await repo.purgeMysql(ws, i === 0 ? userIds : []);
      await repo.purgeMongo(ws);
      await sys.deleteWorkspaceKeys(ws);
    }
    // Counters keyed by the accounts themselves (KB embedding slices, storage aggregates).
    await sys.deleteAccountKeys(userIds);
    // Every instance drops its caches (identity, vectors) and closes the demo's streams.
    for (const ws of workspaceIds)
      await events.publish({ type: 'workspace.deleted', workspaceId: ws });
    for (const userId of userIds) {
      await events.publish({ type: 'sessions.revoked', userId, familyIds: 'all' });
    }
    for (const k of keys) await events.publish({ type: 'api_key.revoked', ...k });
  }

  /**
   * Deletes a demo. The first pass removes everything and frees the slot (a tombstone remains);
   * the final pass (`final`, or the expiry job/sweeper after `finalPassDelayMs`) repeats the
   * deletion for writes that raced the first pass and removes the registry entry. False when
   * nothing was claimed: another purge holds the lease, or the first pass is done and the final
   * pass is not due yet.
   */
  async purge(sessionId: string, reason: string, opts: { final?: boolean } = {}): Promise<boolean> {
    const now = this.now();
    // Once the first pass ran, only a due final pass (or a forced one) may claim the session:
    // callers decide on a possibly stale view, and an early removal would skip the window.
    // Instants come from this instance's clock, not Mongo's: clock skew between instances shifts
    // the window by the skew (NTP keeps it to milliseconds against a window of minutes).
    const finalPassDueBefore = opts.final
      ? null
      : new Date(now.getTime() - this.deps.limits.finalPassDelayMs);
    const session = await this.deps.sys.claimPurge(
      sessionId,
      now,
      PURGE_LEASE_MS,
      finalPassDueBefore,
    );
    if (!session) return false;
    // The claim's lease is the ownership token for the writes that end this purge.
    const lease = session.purgeLockedUntil;
    if (!lease) throw new Error('demo: claimPurge returned a session without a lease');
    const wasPurged = session.purgedAt !== null;
    try {
      const { userIds, workspaceIds } = await this.footprint(session);
      await this.wipe(workspaceIds, userIds);
      this.deps.gate.forget({ demoWorkspaceId: session.demoWorkspaceId, userIds });
      if (!wasPurged) {
        await this.deps.audit.record({
          action: 'demo.session_deleted',
          workspaceId: workspaceIds[0] ?? null,
          actor: { type: 'system' },
          target: { type: 'demo_session', id: sessionId },
          meta: {
            reason,
            ageMinutes: Math.round((now.getTime() - session.createdAt.getTime()) / MINUTE),
            liveAiCalls: session.liveAiCalls,
            recordedAiCalls: session.recordedAiCalls,
            writes: session.writes,
          },
        });
      }
      if (wasPurged || opts.final) {
        await this.deps.sys.remove(sessionId);
        return true;
      }
      // The final-pass window starts when the wipe is done, not when it was claimed.
      const purgedAt = this.now();
      if (!(await this.deps.sys.markPurged(sessionId, lease, purgedAt))) {
        // The lease expired mid-wipe and another purge claimed the session: that purge (or, if
        // it fails, the sweeper) marks the tombstone and schedules the final pass from its end.
        this.deps.logger.warn({ sessionId }, 'demo: purge lost its lease; left to the newer purge');
        return true;
      }
      await this.deps.queue.enqueueSystem({
        type: DEMO_EXPIRE_JOB,
        workspaceId: null,
        payload: { sessionId },
        runAt: new Date(purgedAt.getTime() + this.deps.limits.finalPassDelayMs),
        priorityClass: 'bulk',
        maxAttempts: 10,
        idempotencyKey: `demo.final:${sessionId}`,
      });
      return true;
    } catch (err) {
      await this.deps.sys.releaseLease(
        sessionId,
        lease,
        err instanceof Error ? err.message : String(err),
      );
      throw err;
    }
  }

  /** `demo.expire` job: purge at expiry, or the final pass after a first one. */
  async expire(sessionId: string): Promise<void> {
    const session = await this.deps.sys.find(sessionId);
    if (!session) return;
    const now = this.now().getTime();
    if (session.status === 'purged') {
      const due = (session.purgedAt?.getTime() ?? 0) + this.deps.limits.finalPassDelayMs;
      if (now >= due) await this.purge(sessionId, 'final_pass');
      return;
    }
    if (session.expiresAt.getTime() <= now) await this.purge(sessionId, 'expired');
  }

  /**
   * Sweeper: expired sessions whose job did not run (a sleeping instance), sessions stuck in
   * provisioning, tombstones due their final pass, and demo accounts without a session
   * (a crash between the MySQL commit and the registry). Returns what it purged.
   */
  async sweep(): Promise<{ purged: number; orphans: number }> {
    if (!this.deps.limits.enabled) return { purged: 0, orphans: 0 };
    const now = this.now();
    const { expired, stale, tombstones } = await this.deps.sys.due(
      now,
      STALE_PROVISIONING_MS,
      this.deps.limits.finalPassDelayMs,
    );
    let purged = 0;
    for (const s of [...expired, ...stale]) {
      if (await this.purge(s._id, s.status === 'provisioning' ? 'stale_provisioning' : 'expired'))
        purged++;
    }
    for (const s of tombstones) if (await this.purge(s._id, 'final_pass')) purged++;

    let orphans = 0;
    const accounts = await this.deps.sys.demoAccounts();
    const bySession = new Map<string, string[]>();
    for (const a of accounts) {
      const sid = sessionOfDemoEmail(a.email) ?? `unknown:${a.id}`;
      bySession.set(sid, [...(bySession.get(sid) ?? []), a.id]);
    }
    for (const [sid, userIds] of bySession) {
      if (!sid.startsWith('unknown:') && (await this.deps.sys.find(sid))) continue;
      const workspaces = new Set(await this.deps.sys.workspacesOfUsers(userIds));
      await this.wipe([...workspaces], userIds);
      await this.deps.audit.record({
        action: 'demo.session_deleted',
        workspaceId: [...workspaces][0] ?? null,
        actor: { type: 'system' },
        target: { type: 'demo_session', id: sid.startsWith('unknown:') ? 'unknown' : sid },
        meta: { reason: 'orphan', accounts: userIds.length },
      });
      orphans++;
    }
    return { purged, orphans };
  }
}

/** A refusal with a Retry-After (seconds) for the router to send. */
export class DemoRefusal extends Error {
  constructor(
    readonly error: AppError,
    readonly retryAfterSeconds: number,
  ) {
    super(error.message);
    this.name = 'DemoRefusal';
  }
}
