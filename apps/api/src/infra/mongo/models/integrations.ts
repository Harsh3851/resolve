/* eslint-disable @typescript-eslint/no-unsafe-class-instance-assignment -- Mongoose types SchemaTypeOptions as a class; schema definitions are plain option objects by design */
import { Schema, type Connection, type Model, type Types } from 'mongoose';

/*
 * Phase 6 Mongo collections: webhook deliveries (ADR-0013), analytics rollups and settings
 * (ARCHITECTURE 11). Tenant collections: every one has `workspaceId` and every index starts with
 * it (TTL indexes aside).
 */

type ObjectId = Types.ObjectId;

// ------------------------------------------------------------------ webhook deliveries

export interface WebhookAttemptDoc {
  attempt: number;
  at: Date;
  statusCode: number | null;
  durationMs: number;
  error: string | null;
  responseSnippet: string | null;
}

export interface WebhookDeliveryDoc {
  _id: ObjectId;
  workspaceId: string;
  endpointId: string;
  /** Receiver idempotency key (`X-Resolve-Event-Id`), stable across retries and redeliveries. */
  eventId: string;
  eventType: string;
  /** The exact JSON body signed and sent (at most 64 KB). */
  body: string;
  status: 'pending' | 'succeeded' | 'failed' | 'dead';
  /** Attempts in the current series (a redelivery starts a new series). */
  attempts: number;
  /** Attempts over all series (header `X-Resolve-Delivery-Attempt`). */
  totalAttempts: number;
  /** Incremented per series: keys the delivery jobs, so a redelivery never collides. */
  series: number;
  nextAttemptAt: Date | null;
  /** Set while a worker is sending (per-endpoint concurrency cap). */
  sendingUntil: Date | null;
  lastStatusCode: number | null;
  lastError: string | null;
  log: WebhookAttemptDoc[];
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date;
}

const attemptSchema = new Schema<WebhookAttemptDoc>(
  {
    attempt: { type: Number, required: true },
    at: { type: Date, required: true },
    statusCode: { type: Number, default: null },
    durationMs: { type: Number, required: true },
    error: { type: String, default: null },
    responseSnippet: { type: String, default: null },
  },
  { _id: false },
);

const deliverySchema = new Schema<WebhookDeliveryDoc>(
  {
    workspaceId: { type: String, required: true, immutable: true },
    endpointId: { type: String, required: true },
    eventId: { type: String, required: true },
    eventType: { type: String, required: true },
    body: { type: String, required: true },
    status: { type: String, enum: ['pending', 'succeeded', 'failed', 'dead'], required: true },
    attempts: { type: Number, default: 0 },
    totalAttempts: { type: Number, default: 0 },
    series: { type: Number, default: 1 },
    nextAttemptAt: { type: Date, default: null },
    sendingUntil: { type: Date, default: null },
    lastStatusCode: { type: Number, default: null },
    lastError: { type: String, default: null },
    log: { type: [attemptSchema], default: [] },
    createdAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
  },
  { collection: 'webhook_deliveries', versionKey: false },
);
// One delivery per event and endpoint: fan-out is idempotent (ARCHITECTURE 3.2).
deliverySchema.index({ workspaceId: 1, eventId: 1, endpointId: 1 }, { unique: true });
deliverySchema.index({ workspaceId: 1, endpointId: 1, _id: -1 });
deliverySchema.index({ workspaceId: 1, endpointId: 1, status: 1, _id: -1 });
deliverySchema.index({ workspaceId: 1, endpointId: 1, sendingUntil: 1 });
deliverySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

// ------------------------------------------------------------------ analytics

/** Log-spaced histogram of durations (seconds) for range percentiles. Upper bounds. */
export const DURATION_BUCKETS_SEC: readonly number[] = [
  60,
  300,
  900,
  1_800,
  3_600,
  7_200,
  14_400,
  28_800,
  43_200,
  86_400,
  172_800,
  259_200,
  432_000,
  604_800,
  1_209_600,
  2_592_000,
  Number.POSITIVE_INFINITY,
];

export interface DurationAggDoc {
  count: number;
  sumSec: number;
  medianSec: number | null;
  p90Sec: number | null;
  /** Counts per DURATION_BUCKETS_SEC bucket. */
  hist: number[];
}

export interface AnalyticsDayDoc {
  _id: ObjectId;
  workspaceId: string;
  /** Local date `YYYY-MM-DD` in `timezone`. */
  day: string;
  timezone: string;
  created: {
    total: number;
    byChannel: Record<string, number>;
    byPriority: Record<string, number>;
    byHour: number[];
  };
  resolution: DurationAggDoc;
  firstResponse: DurationAggDoc;
  backlogEnd: { total: number; byPriority: Record<string, number> };
  sla: {
    firstResponse: { met: number; breached: number };
    resolution: { met: number; breached: number };
  };
  ai: {
    resolved: number;
    aiHandled: number;
    triaged: number;
    overridden: number;
    drafts: { accepted: number; edited: number; rejected: number; editRatioSum: number };
  };
  csat: { responses: number; sum: number; distribution: number[] };
  /** AI-first widget chat (ADR-0019); absent on days rolled up before the feature. */
  aiChat?: AnalyticsAiChatDayDoc;
  computedAt: Date;
}

export interface AnalyticsAiChatDayDoc {
  started: number;
  answeredTurns: number;
  resolved: { confirmed: number; assumed: number };
  reopenedAfterAi: number;
  handedOver: { total: number; byReason: Record<string, number> };
  handoverByGate: Record<string, number>;
  feedback: { helpful: number; notHelpful: number };
  answerLatency: DurationAggDoc;
}

const analyticsDaySchema = new Schema<AnalyticsDayDoc>(
  {
    workspaceId: { type: String, required: true, immutable: true },
    day: { type: String, required: true },
    timezone: { type: String, required: true },
    created: { type: Schema.Types.Mixed, required: true },
    resolution: { type: Schema.Types.Mixed, required: true },
    firstResponse: { type: Schema.Types.Mixed, required: true },
    backlogEnd: { type: Schema.Types.Mixed, required: true },
    sla: { type: Schema.Types.Mixed, required: true },
    ai: { type: Schema.Types.Mixed, required: true },
    csat: { type: Schema.Types.Mixed, required: true },
    aiChat: { type: Schema.Types.Mixed, default: undefined },
    computedAt: { type: Date, required: true },
  },
  { collection: 'analytics_days', versionKey: false, minimize: false },
);
analyticsDaySchema.index({ workspaceId: 1, day: 1 }, { unique: true });

export interface AnalyticsSettingsDoc {
  _id: ObjectId;
  workspaceId: string;
  timezone: string;
  csatEnabled: boolean;
  /** Last time the scheduler rolled this workspace up (and the activity it saw). */
  lastRollupAt: Date | null;
  updatedAt: Date;
}

const analyticsSettingsSchema = new Schema<AnalyticsSettingsDoc>(
  {
    workspaceId: { type: String, required: true, immutable: true },
    timezone: { type: String, required: true },
    csatEnabled: { type: Boolean, default: true },
    lastRollupAt: { type: Date, default: null },
    updatedAt: { type: Date, required: true },
  },
  { collection: 'analytics_settings', versionKey: false },
);
analyticsSettingsSchema.index({ workspaceId: 1 }, { unique: true });

// ------------------------------------------------------------------ registry

function model<T>(connection: Connection, name: string, schema: Schema<T>): Model<T> {
  return (connection.models[name] as Model<T> | undefined) ?? connection.model<T>(name, schema);
}

export interface IntegrationsModels {
  deliveries: Model<WebhookDeliveryDoc>;
  analyticsDays: Model<AnalyticsDayDoc>;
  analyticsSettings: Model<AnalyticsSettingsDoc>;
}

export function integrationsModels(connection: Connection): IntegrationsModels {
  return {
    deliveries: model(connection, 'WebhookDelivery', deliverySchema),
    analyticsDays: model(connection, 'AnalyticsDay', analyticsDaySchema),
    analyticsSettings: model(connection, 'AnalyticsSettings', analyticsSettingsSchema),
  };
}
