import { Router } from 'express';
import type { Kysely } from 'kysely';
import type { Connection } from 'mongoose';
import type { Logger } from 'pino';
import type { TicketingConfig } from '../../config/config.js';
import { createBinder, type BinderDeps } from '../../http/contract-route.js';
import type { RawRoute } from '../../http/app.js';
import type { Bind } from '../../http/contract-route.js';
import { systemClock, type Clock } from '../../infra/clock.js';
import { JobQueue } from '../../infra/jobs/queue.js';
import { JobRunner, type RunnerOptions } from '../../infra/jobs/runner.js';
import {
  imapCheckpoints,
  inboundQuarantine,
  imapConnector,
  type MailboxConnector,
} from '../../infra/mail/imap-client.js';
import { addressOf, type Mailer } from '../../infra/mail/mailer.js';
import {
  createEventStream,
  type EventStream,
  type WatchFn,
} from '../../infra/mongo/event-stream.js';
import { ensureIndexes } from '../../infra/mongo/indexes.js';
import { ticketingModels } from '../../infra/mongo/models/ticketing.js';
import { counterModel, eventModel, type EventDoc } from '../../infra/mongo/outbox.js';
import type { SystemEventBus } from '../../infra/mongo/system-events.js';
import type { Database } from '../../infra/mysql/db.js';
import { SecretBox, type EncryptionKey } from '../../infra/security/encryption.js';
import { runInTenant, toWorkspaceId } from '../../infra/tenancy/context.js';
import type { AuditService } from '../audit/service.js';
import { registerChannelRoutes } from '../channels/router.js';
import type { KbEventSink } from '../kb/events.js';
import { KB_INGEST_JOB, KB_INGEST_RETRY } from '../kb/ingest/pipeline.js';
import { ChannelsService } from '../channels/service.js';
import { ImapPoller } from '../inbound/imap-poller.js';
import { InboundPipeline } from '../inbound/pipeline.js';
import { QuarantineService, registerQuarantineRoutes } from '../inbound/quarantine.js';
import { registerInboundWebhookRoutes } from '../inbound/webhooks/router.js';
import type { QuarantineLimits } from '../../infra/mail/quarantine-store.js';
import { RealtimeHub } from '../realtime/hub.js';
import { registerSavedViewRoutes } from '../views/router.js';
import { SavedViewsService } from '../views/service.js';
import { RealtimePublisher, SYSTEM_ACTOR } from '../realtime/publisher.js';
import { registerRealtimeRoutes } from '../realtime/router.js';
import { registerSlaRoutes } from '../sla/router.js';
import { SlaService } from '../sla/service.js';
import type { WorkspacesService } from '../workspaces/service.js';
import { auditRecordHandler, mailSendHandler, replyToAddress, slaCheckHandler } from './jobs.js';
import { ulid } from '../../infra/ids.js';
import type { MailThreading } from '../../infra/mail/mailer.js';
import { registerTicketRoutes } from './router.js';
import { AttachmentStore } from '../../infra/storage/attachment-store.js';
import { storageQuotaFor } from '../../infra/storage/storage-quota.js';
import { AttachmentService } from './attachments.js';
import { registerTicketTrashRoutes } from './trash-router.js';
import { TicketTrashService, type TicketTrashDeps } from './trash.js';
import {
  AUDIT_RECORD_JOB,
  MAIL_SEND_JOB,
  TicketsService,
  type InboundLimits,
  type TicketsServiceDeps,
} from './service.js';
import { SLA_CHECK_JOB } from './sla-timers.js';

export const IMAP_POLL_JOB = 'imap.poll';

export const DEFAULT_TICKETING_CONFIG: TicketingConfig = {
  messageIdDomain: 'resolve.localhost',
  mailMaxAttempts: 8,
  inboundAddress: null,
  trustedAuthservIds: ['mx.google.com'],
  imap: undefined,
  sse: { heartbeatMs: 25_000, maxPerUser: 5, maxPerWorkspace: 500, maxPerInstance: 2_000 },
};

export interface TicketingComposeOptions {
  config?: Partial<TicketingConfig>;
  encryptionKeys?: readonly EncryptionKey[];
  clock?: Clock;
  /** Mail retry backoff (tests shorten it). */
  mailRetry?: { baseMs: number; capMs: number };
  runnerOptions?: RunnerOptions;
  /** Start the job runner (false for ROLE=http and for tests that drive jobs explicitly). */
  runJobs?: boolean;
  /** Injected IMAP transport (tests); defaults to imapflow with `config.imap`. */
  imapConnector?: MailboxConnector;
  /** Change-stream factory override (fault-injection tests). */
  watch?: WatchFn;
  /** Quarantine storage budget overrides (tests use tiny ones). */
  quarantineLimits?: Partial<QuarantineLimits>;
  inboundPerIpPerMinute?: number;
  inboundLimits?: Partial<InboundLimits>;
  /** SSE stream opens per user per minute (default 30). */
  sseReconnectsPerMinute?: number;
  /** Runs inside the transaction storing a customer message (Phase 5 enqueues AI triage). */
  onCustomerMessage?: TicketsServiceDeps['onCustomerMessage'];
  /** Restore window of deleted tickets in days (default 30). */
  trashGraceDays?: number;
  /** AI-first widget chat (ADR-0019): answer job + watchdog per visitor message. */
  onAiChatMessage?: TicketsServiceDeps['onAiChatMessage'];
  /** AI-first widget chat: assumed-resolution check per AI answer. */
  onAiAnswer?: TicketsServiceDeps['onAiAnswer'];
  /** AI-first widget chat: the current assistant name (stored on AI-authored lines). */
  aiAssistantName?: TicketsServiceDeps['aiAssistantName'];
}

export interface TicketingModule {
  tickets: TicketsService;
  /** Per-ticket delete, trash, restore and purge (T4). */
  trash: TicketTrashService;
  /** Attachment content (ADR-0022): the retention sweep removes orphaned files through it. */
  attachments: AttachmentService;
  /** Late-bound: the widget module detaches visitors from deleted conversations. */
  setOnTicketsDeleted(fn: NonNullable<TicketTrashDeps['onTicketsDeleted']>): void;
  /** Late-bound: the widget module re-links the visitor of a restored conversation. */
  setOnTicketRestored(fn: NonNullable<TicketTrashDeps['onTicketRestored']>): void;
  channels: ChannelsService;
  sla: SlaService;
  hub: RealtimeHub;
  publisher: RealtimePublisher;
  pipeline: InboundPipeline;
  quarantine: QuarantineService;
  views: SavedViewsService;
  poller: ImapPoller | null;
  queue: JobQueue;
  runner: JobRunner;
  eventStream: EventStream;
  /**
   * Also receive every committed event (and stream gaps) from this instance's change stream
   * (the widget's visitor streams, Phase 7). Listeners must not throw or block.
   */
  tapEvents(listener: { onEvent: (e: EventDoc) => void; onGap: () => void }): void;
  /** Realtime sink for the knowledge base (`kb.document.changed`, outbox-backed). */
  kbEvents: KbEventSink;
  /**
   * Threading for platform mail about a ticket (the CSAT survey): a new Message-ID, In-Reply-To
   * and References into the conversation, and the plus-addressed Reply-To, so the customer's
   * answer lands on the ticket. Null when the ticket is gone.
   */
  mailThreading: (workspaceId: string, ticketId: string) => Promise<MailThreading | null>;
  clock: Clock;
  rawRoutes: RawRoute[];
  register(bind: Bind): void;
  /** Creates the collections and indexes (await before `start`, then before listening). */
  ready(): Promise<void>;
  /** Starts the event stream, the realtime hub and (unless disabled) the job runner. */
  start(): void;
  /** Refuse new event streams and end open ones (graceful shutdown). */
  beginDrain(): void;
  stop(): Promise<void>;
}

/** Builds the Phase 3 modules (tickets, channels, SLA, realtime, inbound/outbound mail). */
export function composeTicketing(deps: {
  mongo: Connection;
  db: Kysely<Database>;
  logger: Logger;
  audit: AuditService;
  workspaces: WorkspacesService;
  systemEvents: SystemEventBus;
  mailer: Mailer;
  mailFrom: string;
  appBaseUrl: string;
  binder: BinderDeps;
  bound: Set<string>;
  options?: TicketingComposeOptions;
}): TicketingModule {
  const opts = deps.options ?? {};
  const config: TicketingConfig = {
    ...DEFAULT_TICKETING_CONFIG,
    ...opts.config,
    sse: { ...DEFAULT_TICKETING_CONFIG.sse, ...opts.config?.sse },
  };
  const logger = deps.logger.child({ module: 'ticketing' });
  const clock = opts.clock ?? systemClock;
  const queue = new JobQueue(deps.mongo, {
    clock,
    retryPolicies: {
      [MAIL_SEND_JOB]: opts.mailRetry ?? { baseMs: 30_000, capMs: 30 * 60_000 },
      [AUDIT_RECORD_JOB]: { baseMs: 5_000, capMs: 10 * 60_000 },
      [SLA_CHECK_JOB]: { baseMs: 15_000, capMs: 10 * 60_000 },
      [IMAP_POLL_JOB]: { baseMs: 10_000, capMs: 60_000 },
      // The knowledge base shares this queue and runner (compose.ts).
      [KB_INGEST_JOB]: KB_INGEST_RETRY,
    },
  });
  const runner = new JobRunner(queue, deps.logger, { concurrency: 4, ...opts.runnerOptions });
  // Attachment content in GridFS (ADR-0022), charged to the storage ledger of this connection.
  const attachmentStore = new AttachmentStore(deps.mongo);
  const attachments = new AttachmentService({
    store: attachmentStore,
    quota: () => storageQuotaFor(deps.mongo),
    logger,
  });
  // Collections + indexes are ensured once before the first transaction (see ensureIndexes).
  let readyPromise: Promise<void> | undefined;
  const ready = (): Promise<void> => {
    const models = ticketingModels(deps.mongo);
    readyPromise ??= ensureIndexes(deps.mongo, [
      models.tickets,
      models.messages,
      models.customers,
      models.receipts,
      models.webhookTokens,
      models.imapCheckpoints,
      models.quarantine,
      models.savedViews,
      eventModel(deps.mongo),
      counterModel(deps.mongo),
      queue.model,
    ] as unknown as never[])
      .then(() => attachmentStore.ensureIndexes())
      .catch((err: unknown) => {
        readyPromise = undefined;
        throw err;
      });
    return readyPromise;
  };
  const publisher = new RealtimePublisher(deps.mongo, queue, clock, ready);
  const channels = new ChannelsService({
    db: deps.db,
    audit: deps.audit,
    realtime: publisher,
    secrets: new SecretBox(opts.encryptionKeys ?? []),
    appBaseUrl: deps.appBaseUrl,
    inboundAddress: config.inboundAddress,
    workspaceSlug: async (ctx) => (await deps.workspaces.get(ctx)).slug,
    logger,
  });
  const sla = new SlaService(deps.db, deps.audit, publisher, logger);
  const tickets = new TicketsService({
    connection: deps.mongo,
    jobs: queue,
    clock,
    sla,
    workspaces: deps.workspaces,
    logger,
    messageIdDomain: config.messageIdDomain,
    mailFrom: deps.mailFrom,
    mailMaxAttempts: config.mailMaxAttempts,
    ready,
    ...(opts.inboundLimits ? { inboundLimits: opts.inboundLimits } : {}),
    ...(opts.onCustomerMessage ? { onCustomerMessage: opts.onCustomerMessage } : {}),
    ...(opts.onAiChatMessage ? { onAiChatMessage: opts.onAiChatMessage } : {}),
    ...(opts.onAiAnswer ? { onAiAnswer: opts.onAiAnswer } : {}),
    ...(opts.aiAssistantName ? { aiAssistantName: opts.aiAssistantName } : {}),
    attachments,
  });
  let onTicketsDeleted: TicketTrashDeps['onTicketsDeleted'];
  let onTicketRestored: TicketTrashDeps['onTicketRestored'];
  const trash = new TicketTrashService({
    connection: deps.mongo,
    jobs: queue,
    clock,
    logger,
    ready,
    ...(opts.trashGraceDays ? { graceDays: opts.trashGraceDays } : {}),
    onTicketsDeleted: (ws, ids) => onTicketsDeleted?.(ws, ids) ?? Promise.resolve(),
    onTicketRestored: (ws, id) => onTicketRestored?.(ws, id) ?? Promise.resolve(),
    mailMaxAttempts: config.mailMaxAttempts,
    aiTakeover: (ws, list) => tickets.aiTakeoverStep(ws, list),
  });
  const quarantine = inboundQuarantine(deps.mongo, {
    logger,
    ...(opts.quarantineLimits ? { limits: opts.quarantineLimits } : {}),
  });
  const quarantineService = new QuarantineService({ store: quarantine, tickets, clock, logger });
  const views = new SavedViewsService({ connection: deps.mongo, clock });
  const ownAddresses = [
    addressOf(deps.mailFrom),
    ...(config.inboundAddress ? [config.inboundAddress] : []),
  ].map((a) => a.trim().toLowerCase());
  const pipeline = new InboundPipeline({
    tickets,
    ownAddresses,
    trustedAuthservIds: config.trustedAuthservIds,
    quarantine,
    clock,
    logger,
  });

  const hub = new RealtimeHub({
    logger,
    limits: {
      perUser: config.sse.maxPerUser,
      perWorkspace: config.sse.maxPerWorkspace,
      perInstance: config.sse.maxPerInstance,
      heartbeatMs: config.sse.heartbeatMs,
    },
    resolveRole: (workspaceId, userId) => {
      const ws = toWorkspaceId(workspaceId);
      return runInTenant({ workspaceId: ws }, () => deps.workspaces.membershipRole(ws, userId));
    },
  });
  deps.systemEvents.subscribe((e) => {
    hub.onSystemEvent(e);
  });
  const taps: { onEvent: (e: EventDoc) => void; onGap: () => void }[] = [];
  const eventStream = createEventStream({
    connection: deps.mongo,
    logger,
    onEvent: (e) => {
      hub.dispatch(e);
      for (const t of taps) t.onEvent(e);
    },
    onGap: () => {
      hub.closeAll('stream_gap');
      for (const t of taps) t.onGap();
    },
    ...(opts.watch ? { watch: opts.watch } : {}),
  });

  const jobDeps = {
    tickets,
    queue,
    clock,
    channels,
    audit: deps.audit,
    mailer: deps.mailer,
    inboundAddress: config.inboundAddress,
    logger,
  };
  runner.register(MAIL_SEND_JOB, mailSendHandler(jobDeps));
  runner.register(SLA_CHECK_JOB, slaCheckHandler(jobDeps));
  runner.register(AUDIT_RECORD_JOB, auditRecordHandler(jobDeps));

  let poller: ImapPoller | null = null;
  const imap = config.imap;
  const connector =
    opts.imapConnector ??
    (imap
      ? imapConnector({
          host: imap.host,
          port: imap.port,
          secure: imap.secure,
          user: imap.user,
          password: imap.password,
          mailbox: imap.mailbox,
          rejectUnauthorized: imap.rejectUnauthorized,
        })
      : undefined);
  const pollInterval = imap?.pollIntervalMs ?? 60_000;
  const slotJob = (at: number) => {
    const slot = Math.floor(at / pollInterval);
    return {
      type: IMAP_POLL_JOB,
      workspaceId: null,
      runAt: new Date(slot * pollInterval),
      // Per mailbox and slot: every instance enqueues the same key, exactly one claims it.
      idempotencyKey: `imap.poll:${connector?.id ?? 'none'}:${String(slot)}`,
      maxAttempts: 3,
    };
  };
  if (connector && config.inboundAddress) {
    const p = new ImapPoller({
      connector,
      checkpoints: imapCheckpoints(deps.mongo),
      quarantine,
      channels,
      pipeline,
      inboxAddress: config.inboundAddress,
      clock,
      logger,
    });
    poller = p;
    // Recurring poll: the next slot is scheduled BEFORE polling, so a failing poll (retried with
    // backoff, then dead-lettered) never stops the schedule. Keys per slot make it cluster-wide
    // single-flight: every instance enqueues the same key, one claims it.
    runner.register(IMAP_POLL_JOB, async (job) => {
      const now = clock.now().getTime();
      await queue.enqueue(slotJob(now + pollInterval));
      const stats = await p.pollOnce(job.signal);
      if (stats.more) {
        await queue.enqueue({
          ...slotJob(now),
          idempotencyKey: `imap.poll:${connector.id}:more:${String(now)}`,
          runAt: clock.now(),
        });
      }
    });
  }

  const rawRouter = Router();
  const bindRaw = createBinder(rawRouter, deps.binder, deps.bound);
  registerInboundWebhookRoutes(bindRaw, {
    channels,
    tickets,
    pipeline,
    clock,
    logger,
    ...(opts.inboundPerIpPerMinute ? { perIpPerMinute: opts.inboundPerIpPerMinute } : {}),
  });

  const mailThreading = async (
    workspaceId: string,
    ticketId: string,
  ): Promise<MailThreading | null> => {
    const ws = toWorkspaceId(workspaceId);
    const ids = await tickets.mailThreadIds(ws, ticketId);
    if (!ids) return null;
    const channel = await channels.replyChannel(ws, ids.channelId);
    const replyTo = replyToAddress(config.inboundAddress, channel, ids.replyToken);
    // In-Reply-To: the customer's own latest message, as for agent replies. Their mailbox
    // certainly holds that id; the id stored for our last reply may not be the one it was
    // delivered with (the Gmail API replaces the Message-ID, ADR-0020). A conversation with no
    // customer mail yet falls back to the latest stored id.
    const parent = ids.lastInbound ?? ids.references.at(-1);
    return {
      messageId: `${ulid(clock.now().getTime()).toLowerCase()}@${config.messageIdDomain}`,
      ...(parent ? { inReplyTo: parent } : {}),
      references: ids.references,
      ...(replyTo ? { replyTo } : {}),
    };
  };

  return {
    mailThreading,
    tickets,
    trash,
    attachments,
    setOnTicketsDeleted: (fn) => {
      onTicketsDeleted = fn;
    },
    setOnTicketRestored: (fn) => {
      onTicketRestored = fn;
    },
    channels,
    sla,
    hub,
    publisher,
    pipeline,
    quarantine: quarantineService,
    views,
    poller,
    queue,
    runner,
    eventStream,
    tapEvents: (listener) => {
      taps.push(listener);
    },
    kbEvents: {
      publish: (workspaceId, event, session) =>
        runInTenant({ workspaceId }, () =>
          publisher.publishInSession(
            'kb.document.changed',
            {
              documentId: event.documentId,
              action: event.action,
              version: event.version,
              indexState: event.indexState,
            },
            SYSTEM_ACTOR,
            session,
          ),
        ),
    },
    clock,
    rawRoutes: [{ path: '/api/v1', router: rawRouter }],
    register: (bind) => {
      registerTicketRoutes(bind, tickets);
      registerTicketTrashRoutes(bind, trash);
      registerSlaRoutes(bind, sla);
      registerChannelRoutes(bind, channels);
      registerQuarantineRoutes(bind, quarantineService);
      registerSavedViewRoutes(bind, views, tickets);
      registerRealtimeRoutes(bind, {
        hub,
        connection: deps.mongo,
        logger,
        ...(opts.sseReconnectsPerMinute
          ? { reconnectsPerMinute: opts.sseReconnectsPerMinute }
          : {}),
      });
    },
    ready,
    start: () => {
      eventStream.start();
      hub.start();
      if (opts.runJobs !== false) {
        runner.start();
        if (poller) {
          queue.enqueueSystem(slotJob(clock.now().getTime())).catch((err: unknown) => {
            logger.warn({ err }, 'could not schedule the IMAP poll');
          });
        }
      }
    },
    beginDrain: () => {
      hub.beginDrain();
    },
    stop: async () => {
      hub.stop();
      await eventStream.stop();
      await runner.stop();
    },
  };
}
