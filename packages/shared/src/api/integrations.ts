import * as z from 'zod';
import { isoDateTimeSchema, labelSchema, ulidSchema } from '../common/primitives.js';
import { workspaceParamsSchema } from '../workspaces/workspaces.schemas.js';
import type { ApiContract } from './contracts.js';
import { objectIdSchema } from './tickets.js';

/*
 * Phase 6 contracts: outbound webhooks (ADR-0013, ARCHITECTURE 7.2), analytics rollups and CSAT
 * (ARCHITECTURE 11). Webhook endpoints live in MySQL (ULID ids); deliveries, rollups and CSAT
 * live in MongoDB (ObjectId ids).
 */

// ------------------------------------------------------------------ webhooks

/** Events an endpoint can subscribe to. `webhook.ping` is only sent by the test button. */
export const WEBHOOK_EVENT_TYPES = [
  'ticket.created',
  'ticket.updated',
  'ticket.resolved',
  'ticket.replied',
  'ticket.deleted',
  'ticket.restored',
  'message.received',
  'sla.breached',
  'draft.approved',
  'csat.received',
] as const;
export const webhookEventTypeSchema = z.enum(WEBHOOK_EVENT_TYPES);
export type WebhookEventType = z.infer<typeof webhookEventTypeSchema>;

/** Body of every webhook request (`X-Resolve-Event-Id` repeats `id`). */
export const webhookPayloadSchema = z.object({
  id: z.string(),
  type: z.union([webhookEventTypeSchema, z.literal('webhook.ping')]),
  createdAt: isoDateTimeSchema,
  workspaceId: ulidSchema,
  data: z.record(z.string(), z.unknown()),
});
export type WebhookPayload = z.infer<typeof webhookPayloadSchema>;

export const WEBHOOK_DISABLED_REASONS = ['gone', 'failing', 'manual'] as const;

export const webhookEndpointSchema = z.object({
  id: ulidSchema,
  url: z.string(),
  description: z.string().nullable(),
  events: z.array(webhookEventTypeSchema),
  enabled: z.boolean(),
  /** `gone`: the receiver answered 410; `failing`: 20 consecutive dead deliveries. */
  disabledReason: z.enum(WEBHOOK_DISABLED_REASONS).nullable(),
  disabledAt: isoDateTimeSchema.nullable(),
  consecutiveFailures: z.number().int().nonnegative(),
  /** The previous secret still signs (second `v1=`) until this time after a rotation. */
  previousSecretExpiresAt: isoDateTimeSchema.nullable(),
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});
export type WebhookEndpoint = z.infer<typeof webhookEndpointSchema>;

const uniqueEvents = z
  .array(webhookEventTypeSchema)
  .min(1)
  .max(WEBHOOK_EVENT_TYPES.length)
  .refine((e) => new Set(e).size === e.length, 'events must be unique');

/** https only in production; private, loopback and other special-purpose addresses refused. */
const endpointUrlSchema = z.string().trim().min(8).max(2048);

export const createWebhookEndpointRequestSchema = z.object({
  url: endpointUrlSchema,
  description: labelSchema(200).optional(),
  events: uniqueEvents,
});
export type CreateWebhookEndpointRequest = z.infer<typeof createWebhookEndpointRequestSchema>;

export const updateWebhookEndpointRequestSchema = z
  .object({
    url: endpointUrlSchema.optional(),
    description: labelSchema(200).nullable().optional(),
    events: uniqueEvents.optional(),
    /** true re-enables a disabled endpoint and resets its failure count. */
    enabled: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'nothing to update');
export type UpdateWebhookEndpointRequest = z.infer<typeof updateWebhookEndpointRequestSchema>;

export const webhookEndpointListResponseSchema = z.object({
  endpoints: z.array(webhookEndpointSchema),
});

/** The signing secret is returned exactly once (creation and rotation). */
export const webhookEndpointWithSecretResponseSchema = z.object({
  endpoint: webhookEndpointSchema,
  secret: z.string(),
});
export type WebhookEndpointWithSecretResponse = z.infer<
  typeof webhookEndpointWithSecretResponseSchema
>;

export const webhookEndpointParamsSchema = z.object({
  workspaceId: ulidSchema,
  endpointId: ulidSchema,
});
export const webhookDeliveryParamsSchema = z.object({
  workspaceId: ulidSchema,
  endpointId: ulidSchema,
  deliveryId: objectIdSchema,
});

export const WEBHOOK_DELIVERY_STATUSES = ['pending', 'succeeded', 'failed', 'dead'] as const;
export const webhookDeliveryStatusSchema = z.enum(WEBHOOK_DELIVERY_STATUSES);

/** One HTTP attempt (metadata only; the response snippet is truncated, secrets never stored). */
export const webhookAttemptSchema = z.object({
  attempt: z.number().int().positive(),
  at: isoDateTimeSchema,
  statusCode: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative(),
  /** Network or policy failure (timeout, blocked_address, ...), null when a response came back. */
  error: z.string().nullable(),
  /** First 512 bytes of the response body, control characters removed. */
  responseSnippet: z.string().nullable(),
});

export const webhookDeliverySchema = z.object({
  id: objectIdSchema,
  endpointId: ulidSchema,
  eventId: z.string(),
  eventType: z.union([webhookEventTypeSchema, z.literal('webhook.ping')]),
  /** pending: queued or between retries; failed: last attempt not retryable; dead: gave up. */
  status: webhookDeliveryStatusSchema,
  attempts: z.number().int().nonnegative(),
  nextAttemptAt: isoDateTimeSchema.nullable(),
  lastStatusCode: z.number().int().nullable(),
  lastError: z.string().nullable(),
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});
export type WebhookDelivery = z.infer<typeof webhookDeliverySchema>;

export const webhookDeliveryDetailSchema = webhookDeliverySchema.extend({
  /** What was sent: target, header names (the signature is redacted) and the body. */
  request: z.object({
    url: z.string(),
    headers: z.record(z.string(), z.string()),
    body: z.string(),
  }),
  log: z.array(webhookAttemptSchema),
});
export type WebhookDeliveryDetail = z.infer<typeof webhookDeliveryDetailSchema>;

export const webhookDeliveryListQuerySchema = z.object({
  status: webhookDeliveryStatusSchema.optional(),
  /** Delivery id from the previous page (newest first). */
  before: objectIdSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const webhookDeliveryListResponseSchema = z.object({
  deliveries: z.array(webhookDeliverySchema),
  nextCursor: z.string().nullable(),
});

export const webhookDeliveryResponseSchema = z.object({ delivery: webhookDeliveryDetailSchema });

// ------------------------------------------------------------------ analytics

/** IANA time zone the workspace's days are counted in (`Asia/Kolkata`, `Europe/London`). */
export const timeZoneSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, 'must be an IANA time zone');

export const analyticsSettingsSchema = z.object({
  timezone: timeZoneSchema,
  /** Email a one-click satisfaction survey when an email ticket is resolved. */
  csatEnabled: z.boolean(),
});
export type AnalyticsSettings = z.infer<typeof analyticsSettingsSchema>;

export const updateAnalyticsSettingsRequestSchema = analyticsSettingsSchema
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'nothing to update');

const localDaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD');
const count = z.number().int().nonnegative();
const byKey = z.record(z.string(), count);

/** Duration statistics in seconds (null when there were no samples). */
export const durationStatsSchema = z.object({
  count,
  meanSec: z.number().nullable(),
  medianSec: z.number().nullable(),
  p90Sec: z.number().nullable(),
});

/**
 * AI-first widget chat counters for one day (ADR-0019). Honest metrics: confirmed and assumed
 * resolutions are separate, reopens after an AI resolution are counted to subtract, and every
 * handover has a reason and a gate. There is deliberately no "deflection" figure.
 */
export const analyticsAiChatDaySchema = z.object({
  /** AI-first conversations started this day. */
  started: count,
  /** AI answers sent this day. */
  answeredTurns: count,
  resolved: z.object({ confirmed: count, assumed: count }),
  /** AI-resolved conversations reopened this day (subtract from resolutions). */
  reopenedAfterAi: count,
  handedOver: z.object({ total: count, byReason: byKey }),
  handoverByGate: byKey,
  feedback: z.object({ helpful: count, notHelpful: count }),
  /** Time from the visitor message to the AI answer, for answered turns. */
  answerLatency: durationStatsSchema,
});
export type AnalyticsAiChatDay = z.infer<typeof analyticsAiChatDaySchema>;

/** One local day of a workspace (rollup, recomputed by the `analytics.rollup` job). */
export const analyticsDaySchema = z.object({
  day: localDaySchema,
  timezone: z.string(),
  created: z.object({
    total: count,
    byChannel: byKey,
    byPriority: byKey,
    /** Tickets created per local hour (23 or 25 entries on DST change days). */
    byHour: z.array(count),
  }),
  /**
   * Resolution time of tickets the team resolved this day, from when the team's clock started
   * (resolvedAt - (slaStartedAt ?? createdAt)); chats the AI resolved are in `aiChat` instead.
   */
  resolution: durationStatsSchema,
  /** First response time of tickets first answered this day (from slaStartedAt ?? createdAt). */
  firstResponse: durationStatsSchema,
  /** Unresolved tickets (open or pending) at the end of the day. */
  backlogEnd: z.object({ total: count, byPriority: byKey }),
  sla: z.object({
    firstResponse: z.object({ met: count, breached: count }),
    resolution: z.object({ met: count, breached: count }),
  }),
  ai: z.object({
    /** Tickets the team resolved this day (AI-resolved chats excluded). */
    resolved: count,
    /** ...of which only approved, unedited AI drafts were sent to the customer. */
    aiHandled: count,
    triaged: count,
    /** Triage results a person changed (override rate = overridden / triaged). */
    overridden: count,
    drafts: z.object({
      accepted: count,
      edited: count,
      rejected: count,
      /** Mean normalised edit distance of edited drafts. */
      meanEditRatio: z.number().nullable(),
    }),
  }),
  csat: z.object({
    responses: count,
    average: z.number().nullable(),
    /** Count per rating 1..5. */
    distribution: z.array(count).length(5),
  }),
  aiChat: analyticsAiChatDaySchema,
  computedAt: isoDateTimeSchema,
});
export type AnalyticsDay = z.infer<typeof analyticsDaySchema>;

export const analyticsRangeQuerySchema = z
  .object({
    from: localDaySchema,
    to: localDaySchema,
    /** `nextCursor` of the previous page. */
    cursor: localDaySchema.optional(),
    limit: z.coerce.number().int().min(1).max(92).default(31),
  })
  .refine((q) => q.from <= q.to, { error: 'from must not be after to', path: ['from'] })
  .refine((q) => Date.parse(q.to) - Date.parse(q.from) <= 366 * 86_400_000, {
    error: 'at most 366 days',
    path: ['to'],
  });

export const analyticsDaysResponseSchema = z.object({
  days: z.array(analyticsDaySchema),
  nextCursor: z.string().nullable(),
});

export const analyticsSummaryQuerySchema = z
  .object({ from: localDaySchema, to: localDaySchema })
  .refine((q) => q.from <= q.to, { error: 'from must not be after to', path: ['from'] })
  .refine((q) => Date.parse(q.to) - Date.parse(q.from) <= 366 * 86_400_000, {
    error: 'at most 366 days',
    path: ['to'],
  });

/** Totals over a range; percentiles are approximate (histogram bucket upper bounds). */
export const analyticsSummarySchema = z.object({
  from: localDaySchema,
  to: localDaySchema,
  timezone: z.string(),
  created: count,
  createdByChannel: byKey,
  createdByPriority: byKey,
  resolution: durationStatsSchema,
  firstResponse: durationStatsSchema,
  backlogEnd: count,
  slaAttainment: z.object({
    firstResponse: z.number().nullable(),
    resolution: z.number().nullable(),
    breaches: count,
  }),
  aiHandledShare: z.number().nullable(),
  triageOverrideRate: z.number().nullable(),
  drafts: z.object({
    accepted: count,
    edited: count,
    rejected: count,
    meanEditRatio: z.number().nullable(),
  }),
  csat: z.object({
    responses: count,
    average: z.number().nullable(),
    distribution: z.array(count).length(5),
  }),
  /**
   * AI-first widget chat over the range. Rates use the conversations that ended in the range
   * (AI resolutions + handovers) as the denominator and are null without any:
   * - `resolutionRateConfirmed` = (confirmed - reopenedAfterAi) / ended;
   * - `resolutionRateAssumed` = assumed / ended (reported separately);
   * - `handoverRate` = handedOver.total / ended;
   * - `helpfulness` = helpful / (helpful + notHelpful).
   */
  aiChat: analyticsAiChatDaySchema.extend({
    resolutionRateConfirmed: z.number().nullable(),
    resolutionRateAssumed: z.number().nullable(),
    handoverRate: z.number().nullable(),
    helpfulness: z.number().nullable(),
  }),
});
export type AnalyticsSummary = z.infer<typeof analyticsSummarySchema>;

export const rebuildAnalyticsRequestSchema = z
  .object({ from: localDaySchema, to: localDaySchema })
  .refine((q) => q.from <= q.to, { error: 'from must not be after to', path: ['from'] })
  .refine((q) => Date.parse(q.to) - Date.parse(q.from) <= 366 * 86_400_000, {
    error: 'at most 366 days',
    path: ['to'],
  });

export const rebuildAnalyticsResponseSchema = z.object({ queued: z.boolean() });

// ------------------------------------------------------------------ CSAT (public, no login)

/** Signed CSAT token from the survey email (sent in the URL fragment to the web page). */
export const csatTokenSchema = z.string().regex(/^v1\.[A-Za-z0-9_-]{20,300}\.[A-Za-z0-9_-]{43}$/);
export const csatParamsSchema = z.object({ token: csatTokenSchema });

export const csatSurveySchema = z.object({
  workspaceName: z.string(),
  ticketNumber: z.number().int().positive(),
  subject: z.string(),
  /** A rating was already recorded (each link works once). */
  submitted: z.boolean(),
  expiresAt: isoDateTimeSchema,
});
export type CsatSurvey = z.infer<typeof csatSurveySchema>;

export const submitCsatRequestSchema = z.object({
  rating: z.number().int().min(1).max(5),
  comment: z.string().trim().max(1_000).optional(),
});
export type SubmitCsatRequest = z.infer<typeof submitCsatRequestSchema>;

// ------------------------------------------------------------------ operator: outbound mail pause

/** Kill switch for outbound mail (Phase 3 final check FC-M1, ADR-0018). Operator only. */
export const mailPauseSchema = z.object({
  id: objectIdSchema,
  scope: z.enum(['global', 'workspace', 'account']),
  /** Workspace or account (user) id; null for a global pause. */
  targetId: ulidSchema.nullable(),
  /** Also pause verification and password-reset mail (otherwise only replies and notices). */
  includeAccountMail: z.boolean(),
  reason: z.string(),
  until: isoDateTimeSchema.nullable(),
  createdAt: isoDateTimeSchema,
});
export type MailPause = z.infer<typeof mailPauseSchema>;

export const createMailPauseRequestSchema = z
  .object({
    scope: z.enum(['global', 'workspace', 'account']),
    targetId: ulidSchema.optional(),
    includeAccountMail: z.boolean().default(false),
    reason: labelSchema(300),
    until: isoDateTimeSchema.optional(),
  })
  .refine((v) => (v.scope === 'global') === (v.targetId === undefined), {
    error: 'targetId is required for workspace and account pauses, and not allowed for global ones',
    path: ['targetId'],
  });
export type CreateMailPauseRequest = z.infer<typeof createMailPauseRequestSchema>;

export const mailPauseListResponseSchema = z.object({ pauses: z.array(mailPauseSchema) });
export const mailPauseParamsSchema = z.object({ pauseId: objectIdSchema });

// ------------------------------------------------------------------ contracts

function contract<const C extends ApiContract>(c: C): C {
  return c;
}

const V1 = '/api/v1';
const WS = `${V1}/workspaces/:workspaceId`;

/** Phase 6 operations; merged into CONTRACTS. */
export const INTEGRATIONS_CONTRACTS = {
  listWebhookEndpoints: contract({
    operationId: 'listWebhookEndpoints',
    method: 'get',
    path: `${WS}/webhooks`,
    summary: 'Outbound webhook endpoints of the workspace (secrets are never returned).',
    tag: 'webhooks',
    auth: 'bearer',
    permission: 'webhooks.manage',
    params: workspaceParamsSchema,
    responses: { 200: webhookEndpointListResponseSchema },
  }),
  createWebhookEndpoint: contract({
    operationId: 'createWebhookEndpoint',
    method: 'post',
    path: `${WS}/webhooks`,
    summary:
      'Add an endpoint (https, public address) for the chosen events. The signing secret is in this response only (ADR-0013). At most 10 per workspace.',
    tag: 'webhooks',
    auth: 'bearer',
    permission: 'webhooks.manage',
    params: workspaceParamsSchema,
    body: createWebhookEndpointRequestSchema,
    responses: { 201: webhookEndpointWithSecretResponseSchema },
    errors: [409, 503],
  }),
  updateWebhookEndpoint: contract({
    operationId: 'updateWebhookEndpoint',
    method: 'patch',
    path: `${WS}/webhooks/:endpointId`,
    summary:
      'Change the URL, description or events; `enabled: true` re-enables a disabled endpoint.',
    tag: 'webhooks',
    auth: 'bearer',
    permission: 'webhooks.manage',
    params: webhookEndpointParamsSchema,
    body: updateWebhookEndpointRequestSchema,
    responses: { 200: webhookEndpointSchema },
  }),
  deleteWebhookEndpoint: contract({
    operationId: 'deleteWebhookEndpoint',
    method: 'delete',
    path: `${WS}/webhooks/:endpointId`,
    summary: 'Delete an endpoint; pending deliveries to it are dropped.',
    tag: 'webhooks',
    auth: 'bearer',
    permission: 'webhooks.manage',
    params: webhookEndpointParamsSchema,
    responses: { 204: null },
  }),
  rotateWebhookSecret: contract({
    operationId: 'rotateWebhookSecret',
    method: 'post',
    path: `${WS}/webhooks/:endpointId/rotate`,
    summary:
      'Issue a new signing secret. For 24 h requests carry two `v1=` signatures (new and previous) so receivers can switch without downtime.',
    tag: 'webhooks',
    auth: 'bearer',
    permission: 'webhooks.manage',
    params: webhookEndpointParamsSchema,
    responses: { 200: webhookEndpointWithSecretResponseSchema },
    errors: [503],
  }),
  testWebhookEndpoint: contract({
    operationId: 'testWebhookEndpoint',
    method: 'post',
    path: `${WS}/webhooks/:endpointId/test`,
    summary: 'Send a signed `webhook.ping` now (one attempt, no retries) and return the attempt.',
    tag: 'webhooks',
    auth: 'bearer',
    permission: 'webhooks.manage',
    params: webhookEndpointParamsSchema,
    responses: { 200: webhookDeliveryResponseSchema },
    errors: [429],
  }),
  listWebhookDeliveries: contract({
    operationId: 'listWebhookDeliveries',
    method: 'get',
    path: `${WS}/webhooks/:endpointId/deliveries`,
    summary: 'Delivery log of an endpoint, newest first (kept 30 days).',
    tag: 'webhooks',
    auth: 'bearer',
    permission: 'webhooks.manage',
    params: webhookEndpointParamsSchema,
    query: webhookDeliveryListQuerySchema,
    responses: { 200: webhookDeliveryListResponseSchema },
  }),
  getWebhookDelivery: contract({
    operationId: 'getWebhookDelivery',
    method: 'get',
    path: `${WS}/webhooks/:endpointId/deliveries/:deliveryId`,
    summary: 'One delivery with the request sent and every attempt.',
    tag: 'webhooks',
    auth: 'bearer',
    permission: 'webhooks.manage',
    params: webhookDeliveryParamsSchema,
    responses: { 200: webhookDeliveryResponseSchema },
  }),
  redeliverWebhook: contract({
    operationId: 'redeliverWebhook',
    method: 'post',
    path: `${WS}/webhooks/:endpointId/deliveries/:deliveryId/redeliver`,
    summary:
      'Queue a finished delivery again (same event id, so receivers dedupe) with a fresh set of attempts.',
    tag: 'webhooks',
    auth: 'bearer',
    permission: 'webhooks.manage',
    params: webhookDeliveryParamsSchema,
    responses: { 200: webhookDeliveryResponseSchema },
    errors: [409],
  }),

  getAnalyticsSettings: contract({
    operationId: 'getAnalyticsSettings',
    method: 'get',
    path: `${WS}/analytics/settings`,
    summary: 'Time zone days are counted in, and whether CSAT surveys are emailed.',
    tag: 'analytics',
    auth: 'bearer',
    permission: 'analytics.read',
    params: workspaceParamsSchema,
    responses: { 200: analyticsSettingsSchema },
  }),
  updateAnalyticsSettings: contract({
    operationId: 'updateAnalyticsSettings',
    method: 'patch',
    path: `${WS}/analytics/settings`,
    summary: 'Change the time zone (the last 90 days are recomputed) or the CSAT setting.',
    tag: 'analytics',
    auth: 'bearer',
    permission: 'workspace.update',
    params: workspaceParamsSchema,
    body: updateAnalyticsSettingsRequestSchema,
    responses: { 200: analyticsSettingsSchema },
  }),
  listAnalyticsDays: contract({
    operationId: 'listAnalyticsDays',
    method: 'get',
    path: `${WS}/analytics/days`,
    summary:
      'Daily rollups for a local date range (oldest first, cursor pages). Rollups refresh every 15 minutes; days without data are omitted.',
    tag: 'analytics',
    auth: 'bearerOrApiKey',
    permission: 'analytics.read',
    params: workspaceParamsSchema,
    query: analyticsRangeQuerySchema,
    responses: { 200: analyticsDaysResponseSchema },
  }),
  getAnalyticsSummary: contract({
    operationId: 'getAnalyticsSummary',
    method: 'get',
    path: `${WS}/analytics/summary`,
    summary: 'Totals and rates over a local date range, from the daily rollups.',
    tag: 'analytics',
    auth: 'bearerOrApiKey',
    permission: 'analytics.read',
    params: workspaceParamsSchema,
    query: analyticsSummaryQuerySchema,
    responses: { 200: analyticsSummarySchema },
  }),
  exportAnalyticsDays: contract({
    operationId: 'exportAnalyticsDays',
    method: 'get',
    path: `${WS}/analytics/days.csv`,
    summary: 'The daily rollups of a range as CSV (one row per day).',
    tag: 'analytics',
    auth: 'bearerOrApiKey',
    permission: 'analytics.read',
    params: workspaceParamsSchema,
    query: analyticsSummaryQuerySchema,
    stream: 'text/csv',
    responses: { 200: null },
  }),
  exportCsatResponses: contract({
    operationId: 'exportCsatResponses',
    method: 'get',
    path: `${WS}/analytics/csat.csv`,
    summary:
      'CSAT responses of a range as CSV (ticket, rating, comment); cells that a spreadsheet would run as a formula are neutralised.',
    tag: 'analytics',
    auth: 'bearerOrApiKey',
    permission: 'analytics.read',
    params: workspaceParamsSchema,
    query: analyticsSummaryQuerySchema,
    stream: 'text/csv',
    responses: { 200: null },
  }),
  rebuildAnalytics: contract({
    operationId: 'rebuildAnalytics',
    method: 'post',
    path: `${WS}/analytics/rebuild`,
    summary:
      'Recompute the rollups of a date range in the background (31-day chunks). One rebuild at a time per workspace (409) and at most 3 an hour (429).',
    tag: 'analytics',
    auth: 'bearer',
    permission: 'workspace.update',
    params: workspaceParamsSchema,
    body: rebuildAnalyticsRequestSchema,
    responses: { 202: rebuildAnalyticsResponseSchema },
    errors: [409, 429],
  }),

  listMailPauses: contract({
    operationId: 'listMailPauses',
    method: 'get',
    path: `${V1}/ops/mail-pauses`,
    summary:
      'Operator only (`X-Resolve-Operator-Token`; 404 otherwise): active pauses of outbound mail.',
    tag: 'ops',
    auth: 'none',
    responses: { 200: mailPauseListResponseSchema },
  }),
  createMailPause: contract({
    operationId: 'createMailPause',
    method: 'post',
    path: `${V1}/ops/mail-pauses`,
    summary:
      'Operator only: pause outbound mail globally, for a workspace or for an account (replies are deferred, not dropped). Audited.',
    tag: 'ops',
    auth: 'none',
    body: createMailPauseRequestSchema,
    responses: { 201: mailPauseSchema },
  }),
  deleteMailPause: contract({
    operationId: 'deleteMailPause',
    method: 'delete',
    path: `${V1}/ops/mail-pauses/:pauseId`,
    summary: 'Operator only: lift a pause. Audited.',
    tag: 'ops',
    auth: 'none',
    params: mailPauseParamsSchema,
    responses: { 204: null },
  }),

  getCsatSurvey: contract({
    operationId: 'getCsatSurvey',
    method: 'get',
    path: `${V1}/csat/:token`,
    summary:
      'The survey behind a CSAT link (no login). Tampered, unknown and expired links are 404.',
    tag: 'analytics',
    auth: 'none',
    params: csatParamsSchema,
    responses: { 200: csatSurveySchema },
  }),
  submitCsat: contract({
    operationId: 'submitCsat',
    method: 'post',
    path: `${V1}/csat/:token`,
    summary: 'Record the rating (1-5) and an optional comment. Each link works once (409 after).',
    tag: 'analytics',
    auth: 'none',
    params: csatParamsSchema,
    body: submitCsatRequestSchema,
    responses: { 204: null },
    errors: [409],
  }),
} as const satisfies Record<string, ApiContract>;
