import type { Connection } from 'mongoose';
import type { Logger } from 'pino';
import type { RawRoute } from '../../http/app.js';
import type { Bind } from '../../http/contract-route.js';
import { ensureIndexes } from '../../infra/mongo/indexes.js';
import type { Mailer } from '../../infra/mail/mailer.js';
import type { QuotaStore } from '../../infra/quota/quota-store.js';
import { SecretBox, type EncryptionKey } from '../../infra/security/encryption.js';
import type { ChatAnswerService } from '../ai/chat.js';
import type { AiGateway } from '../ai/gateway.js';
import type { AiSettingsService } from '../ai/settings.js';
import type { AuditService } from '../audit/service.js';
import type { KbModule } from '../kb/compose.js';
import type { TicketingModule } from '../tickets/compose.js';
import type { WorkspacesService } from '../workspaces/service.js';
import { widgetModels, widgetRepository } from './repository.js';
import { registerWidgetAdminRoutes, widgetPublicRouter } from './router.js';
import { WidgetService, type WidgetLimits } from './service.js';
import { DEFAULT_WIDGET_STREAM_LIMITS, WidgetStreams, type WidgetStreamLimits } from './stream.js';
import { VisitorTokens } from './tokens.js';
import { UploadSlots } from './upload-slots.js';

export interface WidgetComposeOptions {
  limits?: Partial<WidgetLimits>;
  streamLimits?: Partial<WidgetStreamLimits>;
  /** Requests per IP per minute across the public widget API. */
  perIpPerMinute?: number;
  /** Visitor token lifetime (tests). */
  tokenTtlSeconds?: number;
}

export interface WidgetModule {
  service: WidgetService;
  /** In-flight visitor uploads (diagnostics and tests). */
  uploadSlots: UploadSlots;
  streams: WidgetStreams;
  rawRoutes: RawRoute[];
  register(bind: Bind): void;
  ready(): Promise<void>;
  start(): void;
  beginDrain(): void;
  stop(): void;
}

/** Builds the chat widget module (Phase 7). */
export function composeWidget(deps: {
  mongo: Connection;
  logger: Logger;
  audit: AuditService;
  workspaces: WorkspacesService;
  ticketing: TicketingModule;
  kb: KbModule;
  quotas: QuotaStore;
  /** Owner notices (slow mode); the platform's guarded mailer. */
  mailer?: Pick<Mailer, 'send'>;
  encryptionKeys: readonly EncryptionKey[];
  /** Access-token secrets (current first); visitor-token keys are derived from them. */
  tokenSecrets: readonly string[];
  bound: Set<string>;
  /** AI-first chat (ADR-0019); without it AI answers are unavailable. */
  ai?: { settings: AiSettingsService; gateway: AiGateway; chat: ChatAnswerService };
  options?: WidgetComposeOptions;
}): WidgetModule {
  const opts = deps.options ?? {};
  const logger = deps.logger.child({ module: 'widget' });
  const service = new WidgetService({
    connection: deps.mongo,
    tickets: deps.ticketing.tickets,
    kb: { service: deps.kb.service, search: deps.kb.search },
    workspaces: deps.workspaces,
    quotas: deps.quotas,
    ...(deps.mailer ? { mailer: deps.mailer } : {}),
    secrets: new SecretBox(deps.encryptionKeys),
    audit: deps.audit,
    tokens: new VisitorTokens(deps.tokenSecrets, opts.tokenTtlSeconds),
    clock: deps.ticketing.clock,
    logger,
    ...(opts.limits ? { limits: opts.limits } : {}),
    ...(deps.ai ? { ai: deps.ai } : {}),
  });
  const streams = new WidgetStreams(
    { ...DEFAULT_WIDGET_STREAM_LIMITS, ...opts.streamLimits },
    logger,
  );
  // Visitors of a deleted conversation are detached, so it can never be revived from the widget.
  deps.ticketing.setOnTicketsDeleted(async (workspaceId, ticketIds) => {
    await widgetRepository(deps.mongo, workspaceId).detachTickets(ticketIds);
  });
  // A restored conversation goes back to its visitor (if the session still exists and they have
  // not started a new conversation meanwhile).
  deps.ticketing.setOnTicketRestored(async (workspaceId, ticketId) => {
    await widgetRepository(deps.mongo, workspaceId).reattachTicket(ticketId);
  });
  deps.ticketing.tapEvents({
    onEvent: (e) => {
      streams.dispatch(e);
    },
    // Missed events cannot be replayed to visitors: end the streams, clients catch up by id.
    onGap: () => {
      streams.closeAll('stream_gap');
    },
  });
  const uploadSlots = new UploadSlots();
  const router = widgetPublicRouter({
    widget: service,
    streams,
    bound: deps.bound,
    uploadSlots,
    ...(opts.perIpPerMinute ? { perIpPerMinute: opts.perIpPerMinute } : {}),
  });
  return {
    service,
    uploadSlots,
    streams,
    rawRoutes: [{ path: '/api/v1/widget', router }],
    register: (bind) => {
      registerWidgetAdminRoutes(bind, service);
    },
    ready: async () => {
      const m = widgetModels(deps.mongo);
      await ensureIndexes(deps.mongo, [m.configs, m.visitors] as unknown as never[]);
    },
    start: () => {
      streams.start();
    },
    beginDrain: () => {
      streams.beginDrain();
    },
    stop: () => {
      streams.stop();
    },
  };
}
