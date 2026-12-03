/* eslint-disable @typescript-eslint/no-unsafe-class-instance-assignment -- Mongoose types SchemaTypeOptions as a class; schema definitions are plain option objects by design */
import mongoose, { Schema, type ClientSession, type Connection, type Model } from 'mongoose';
import type {
  AiChatGate,
  AiHandoverReason,
  AgentActionStatus,
  AiDraftFlag,
  AiDraftStatus,
  AiProvider,
  AiPurpose,
  AiSentiment,
  AiTool,
  TicketPriority,
} from '@resolve/shared';
import { ensureIndexes } from '../../infra/mongo/indexes.js';
import { isMongoDuplicate, ticketingModels } from '../../infra/mongo/models/ticketing.js';
import { op } from '../../infra/mongo/trusted.js';
import type { WorkspaceId } from '../../infra/tenancy/context.js';

/*
 * AI collections (ARCHITECTURE 3.2, Phase 5). Every schema carries `workspaceId`, every index
 * leads with it (TTL indexes aside), and every method takes the workspace from the caller's
 * tenant scope, so the tenancy plugin rejects anything else (ADR-0007). Nothing here stores a
 * prompt or a provider key: the call log is metadata only and the cache holds the validated,
 * PII-masked model output.
 */

type ObjectId = mongoose.Types.ObjectId;
const { ObjectId } = mongoose.Types;
type Session = ClientSession | undefined;
const withSession = (session: Session) => (session ? { session } : {});

export const AI_CACHE_TTL_SECONDS = 7 * 86_400;

export interface TriageOverrideDoc {
  field: 'category' | 'priority' | 'sentiment' | 'language';
  aiValue: string | null;
  value: string | null;
  by: string | null;
  source: 'agent' | 'ticket_edit';
  at: Date;
}

export interface AiTriageDoc {
  _id: ObjectId;
  workspaceId: string;
  ticketId: ObjectId;
  category: string | null;
  priority: TicketPriority;
  sentiment: AiSentiment;
  language: string;
  summary: string;
  confidence: { category: number; priority: number; sentiment: number; language: number };
  applied: { category: boolean; priority: boolean; sentiment: boolean };
  /** Fields left unset because the confidence was below the floor. */
  abstained?: ('category' | 'priority' | 'sentiment')[];
  /** Values the AI last wrote to the ticket: a ticket value that differs was set by a person. */
  appliedValues: { category: string | null; priority: string | null; sentiment: number | null };
  provider: AiProvider;
  model: string;
  promptVersion: string;
  injectionSuspected: boolean;
  overrides: TriageOverrideDoc[];
  runs: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface DraftCitationDoc {
  n: number;
  chunkId: string;
  documentId: string;
  title: string;
  anchor: string | null;
  snippet: string;
  /** Full passage offered to the model (server-side only: policy checks of edited replies). */
  text?: string;
  similarity: number | null;
  /** The article was a verified policy at the cited version (older drafts: absent = false). */
  verified?: boolean;
}

/** A KB article an admin marked "verified policy" at a given version (final check R1). */
export interface AiVerifiedDocumentDoc {
  _id: ObjectId;
  workspaceId: string;
  documentId: string;
  docVersion: number;
  title: string;
  uploaded: boolean;
  verifiedBy: string | null;
  verifiedAt: Date;
}

export interface AiDraftDoc {
  _id: ObjectId;
  workspaceId: string;
  ticketId: ObjectId;
  /** The customer message the draft answers (latest inbound at generation time). */
  sourceMessageId: ObjectId | null;
  status: AiDraftStatus;
  body: string;
  noConfidentAnswer: boolean;
  flags: AiDraftFlag[];
  /** Sentences held back by the ground check / output policy (older drafts: absent). */
  issues?: { index: number; text: string; reasons: string[] }[];
  needsReview?: boolean;
  acknowledgedIssues?: number[] | null;
  citations: DraftCitationDoc[];
  /** Judge verdicts per sentence (restored text), reused when an edited reply is re-checked. */
  entailment?: { text: string; verdict: string }[];
  confidence: number | null;
  grounding: {
    factualSentences: number;
    citedSentences: number;
    removedSentences: number;
    citationMarkers: number;
    validMarkers: number;
  };
  provider: AiProvider | null;
  model: string | null;
  promptVersion: string;
  outcome: 'accepted' | 'edited' | 'rejected' | 'superseded' | null;
  finalText: string | null;
  editDistance: number | null;
  editRatio: number | null;
  decidedBy: string | null;
  decidedAt: Date | null;
  rejectReason: string | null;
  sentMessageId: ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AgentActionDoc {
  _id: ObjectId;
  workspaceId: string;
  ticketId: ObjectId;
  draftId: ObjectId | null;
  tool: AiTool;
  args: Record<string, unknown>;
  rationale: string;
  status: AgentActionStatus;
  requiresConfirmation: boolean;
  result: string | null;
  error: string | null;
  decidedBy: string | null;
  decidedAt: Date | null;
  rejectReason: string | null;
  executedAt: Date | null;
  idempotencyKey: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface AiCacheDoc {
  _id: ObjectId;
  workspaceId: string;
  key: string;
  purpose: AiPurpose;
  provider: AiProvider;
  model: string;
  response: unknown;
  createdAt: Date;
}

export interface AiCallAttemptDoc {
  provider: AiProvider;
  model: string;
  outcome: string;
  latencyMs: number;
  status: number | null;
}

export interface AiCallDoc {
  _id: ObjectId;
  workspaceId: string;
  purpose: AiPurpose;
  ticketId: ObjectId | null;
  promptVersion: string;
  provider: AiProvider | null;
  model: string | null;
  outcome: 'ok' | 'cached' | 'invalid_output' | 'unavailable' | 'quota_exceeded';
  attempts: AiCallAttemptDoc[];
  tokensIn: number;
  tokensOut: number;
  latencyMs: number;
  redaction: { applied: boolean; counts: Record<string, number> };
  citations: { total: number; valid: number } | null;
  requestId: string | null;
  createdAt: Date;
  expiresAt: Date;
}

const overrideSchema = new Schema<TriageOverrideDoc>(
  {
    field: { type: String, required: true },
    aiValue: { type: String, default: null },
    value: { type: String, default: null },
    by: { type: String, default: null },
    source: { type: String, required: true },
    at: { type: Date, required: true },
  },
  { _id: false },
);

const triageSchema = new Schema<AiTriageDoc>(
  {
    workspaceId: { type: String, required: true, immutable: true },
    ticketId: { type: Schema.Types.ObjectId, required: true },
    category: { type: String, default: null },
    priority: { type: String, required: true },
    sentiment: { type: String, required: true },
    language: { type: String, required: true },
    summary: { type: String, default: '' },
    confidence: {
      category: { type: Number, default: 0 },
      priority: { type: Number, default: 0 },
      sentiment: { type: Number, default: 0 },
      language: { type: Number, default: 0 },
    },
    applied: {
      category: { type: Boolean, default: false },
      priority: { type: Boolean, default: false },
      sentiment: { type: Boolean, default: false },
    },
    abstained: { type: [String], default: [] },
    appliedValues: {
      category: { type: String, default: null },
      priority: { type: String, default: null },
      sentiment: { type: Number, default: null },
    },
    provider: { type: String, required: true },
    model: { type: String, required: true },
    promptVersion: { type: String, required: true },
    injectionSuspected: { type: Boolean, default: false },
    overrides: { type: [overrideSchema], default: [] },
    runs: { type: Number, default: 1 },
    createdAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true },
  },
  { collection: 'ai_triage', versionKey: false, minimize: false },
);
triageSchema.index({ workspaceId: 1, ticketId: 1 }, { unique: true });

const citationSchema = new Schema<DraftCitationDoc>(
  {
    n: { type: Number, required: true },
    chunkId: { type: String, required: true },
    documentId: { type: String, required: true },
    title: { type: String, default: '' },
    anchor: { type: String, default: null },
    snippet: { type: String, default: '' },
    text: { type: String, default: '' },
    similarity: { type: Number, default: null },
    verified: { type: Boolean, default: false },
  },
  { _id: false },
);

const verifiedDocumentSchema = new Schema<AiVerifiedDocumentDoc>(
  {
    workspaceId: { type: String, required: true, immutable: true },
    documentId: { type: String, required: true },
    docVersion: { type: Number, required: true },
    title: { type: String, default: '' },
    uploaded: { type: Boolean, default: false },
    verifiedBy: { type: String, default: null },
    verifiedAt: { type: Date, required: true },
  },
  { collection: 'ai_verified_documents', versionKey: false, minimize: false },
);
verifiedDocumentSchema.index({ workspaceId: 1, documentId: 1 }, { unique: true });

const draftSchema = new Schema<AiDraftDoc>(
  {
    workspaceId: { type: String, required: true, immutable: true },
    ticketId: { type: Schema.Types.ObjectId, required: true },
    sourceMessageId: { type: Schema.Types.ObjectId, default: null },
    status: { type: String, required: true },
    body: { type: String, default: '' },
    noConfidentAnswer: { type: Boolean, default: false },
    flags: { type: [String], default: [] },
    issues: {
      type: [
        new Schema(
          {
            index: { type: Number, required: true },
            text: { type: String, default: '' },
            reasons: { type: [String], default: [] },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    needsReview: { type: Boolean, default: false },
    acknowledgedIssues: { type: [Number], default: null },
    citations: { type: [citationSchema], default: [] },
    entailment: {
      type: [
        new Schema(
          { text: { type: String, default: '' }, verdict: { type: String, required: true } },
          { _id: false },
        ),
      ],
      default: [],
    },
    confidence: { type: Number, default: null },
    grounding: {
      factualSentences: { type: Number, default: 0 },
      citedSentences: { type: Number, default: 0 },
      removedSentences: { type: Number, default: 0 },
      citationMarkers: { type: Number, default: 0 },
      validMarkers: { type: Number, default: 0 },
    },
    provider: { type: String, default: null },
    model: { type: String, default: null },
    promptVersion: { type: String, required: true },
    outcome: { type: String, default: null },
    finalText: { type: String, default: null },
    editDistance: { type: Number, default: null },
    editRatio: { type: Number, default: null },
    decidedBy: { type: String, default: null },
    decidedAt: { type: Date, default: null },
    rejectReason: { type: String, default: null },
    sentMessageId: { type: Schema.Types.ObjectId, default: null },
    createdAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true },
  },
  { collection: 'ai_drafts', versionKey: false, minimize: false },
);
draftSchema.index({ workspaceId: 1, ticketId: 1, createdAt: -1 });
draftSchema.index({ workspaceId: 1, status: 1, createdAt: 1 });

const actionSchema = new Schema<AgentActionDoc>(
  {
    workspaceId: { type: String, required: true, immutable: true },
    ticketId: { type: Schema.Types.ObjectId, required: true },
    draftId: { type: Schema.Types.ObjectId, default: null },
    tool: { type: String, required: true },
    args: { type: Schema.Types.Mixed, default: {} },
    rationale: { type: String, default: '' },
    status: { type: String, required: true },
    requiresConfirmation: { type: Boolean, default: false },
    result: { type: String, default: null },
    error: { type: String, default: null },
    decidedBy: { type: String, default: null },
    decidedAt: { type: Date, default: null },
    rejectReason: { type: String, default: null },
    executedAt: { type: Date, default: null },
    idempotencyKey: { type: String, required: true },
    createdAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true },
  },
  { collection: 'agent_actions', versionKey: false, minimize: false },
);
actionSchema.index({ workspaceId: 1, ticketId: 1, createdAt: -1 });
actionSchema.index({ workspaceId: 1, idempotencyKey: 1 }, { unique: true });

const cacheSchema = new Schema<AiCacheDoc>(
  {
    workspaceId: { type: String, required: true, immutable: true },
    key: { type: String, required: true },
    purpose: { type: String, required: true },
    provider: { type: String, required: true },
    model: { type: String, required: true },
    response: { type: Schema.Types.Mixed, required: true },
    createdAt: { type: Date, required: true },
  },
  { collection: 'ai_cache', versionKey: false, minimize: false },
);
cacheSchema.index({ workspaceId: 1, key: 1 }, { unique: true });
cacheSchema.index({ createdAt: 1 }, { expireAfterSeconds: AI_CACHE_TTL_SECONDS });

const attemptSchema = new Schema<AiCallAttemptDoc>(
  {
    provider: { type: String, required: true },
    model: { type: String, required: true },
    outcome: { type: String, required: true },
    latencyMs: { type: Number, required: true },
    status: { type: Number, default: null },
  },
  { _id: false },
);

const callSchema = new Schema<AiCallDoc>(
  {
    workspaceId: { type: String, required: true, immutable: true },
    purpose: { type: String, required: true },
    ticketId: { type: Schema.Types.ObjectId, default: null },
    promptVersion: { type: String, required: true },
    provider: { type: String, default: null },
    model: { type: String, default: null },
    outcome: { type: String, required: true },
    attempts: { type: [attemptSchema], default: [] },
    tokensIn: { type: Number, default: 0 },
    tokensOut: { type: Number, default: 0 },
    latencyMs: { type: Number, default: 0 },
    redaction: {
      applied: { type: Boolean, default: false },
      counts: { type: Schema.Types.Mixed, default: {} },
    },
    citations: {
      type: new Schema(
        { total: { type: Number, default: 0 }, valid: { type: Number, default: 0 } },
        { _id: false },
      ),
      default: null,
    },
    requestId: { type: String, default: null },
    createdAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
  },
  { collection: 'ai_calls', versionKey: false, minimize: false },
);
callSchema.index({ workspaceId: 1, _id: -1 });
callSchema.index({ workspaceId: 1, purpose: 1, _id: -1 });
// Per-entry expiry from the workspace's retention window (ADR-0010: metadata only, <= 90 days).
callSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/**
 * One AI decision on one visitor message of an AI-first widget chat (ADR-0019). Unique per
 * (workspace, ticket, visitor message): a duplicate job can never decide twice. No prompt or
 * sentence text is stored, only reasons, ids, verdicts and the model's (masked) signals.
 */
export interface AiChatTurnDoc {
  _id: ObjectId;
  workspaceId: string;
  ticketId: ObjectId;
  sourceMessageId: ObjectId;
  /** AI answers already sent in the conversation + 1 when this decision was made. */
  turn: number;
  decision: 'answered' | 'handover' | 'superseded';
  reason: AiHandoverReason | null;
  gate: AiChatGate;
  matched: string | null;
  sources: {
    documentId: string;
    docVersion: number;
    chunkId: string;
    title: string;
    anchor: string | null;
    similarity: number;
    verified: boolean;
  }[];
  answerMessageId: ObjectId | null;
  sentences: number;
  heldBack: string[];
  verdicts: ('supported' | 'contradicted' | 'unsupported' | 'missing')[];
  judge: 'supported' | 'failed' | 'unavailable' | 'skipped';
  signals: {
    needsHuman: boolean;
    humanRequested: boolean;
    needsAccountData: boolean;
    topic: string | null;
    sentiment: number | null;
    confidence: number | null;
    intent: string | null;
  } | null;
  provider: AiProvider | null;
  model: string | null;
  promptVersion: string | null;
  callIds: string[];
  tokensIn: number;
  tokensOut: number;
  cached: boolean;
  latencyMs: number | null;
  feedback: 'helpful' | 'not_helpful' | null;
  createdAt: Date;
}

const chatTurnSchema = new Schema<AiChatTurnDoc>(
  {
    workspaceId: { type: String, required: true },
    ticketId: { type: Schema.Types.ObjectId, required: true },
    sourceMessageId: { type: Schema.Types.ObjectId, required: true },
    turn: { type: Number, required: true },
    decision: { type: String, enum: ['answered', 'handover', 'superseded'], required: true },
    reason: { type: String, default: null },
    gate: { type: String, required: true },
    matched: { type: String, default: null },
    sources: {
      type: [
        new Schema(
          {
            documentId: { type: String, required: true },
            docVersion: { type: Number, required: true },
            chunkId: { type: String, required: true },
            title: { type: String, required: true },
            anchor: { type: String, default: null },
            similarity: { type: Number, required: true },
            verified: { type: Boolean, required: true },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    answerMessageId: { type: Schema.Types.ObjectId, default: null },
    sentences: { type: Number, default: 0 },
    heldBack: { type: [String], default: [] },
    verdicts: { type: [String], default: [] },
    judge: {
      type: String,
      enum: ['supported', 'failed', 'unavailable', 'skipped'],
      required: true,
    },
    signals: {
      type: new Schema(
        {
          needsHuman: { type: Boolean, required: true },
          humanRequested: { type: Boolean, required: true },
          needsAccountData: { type: Boolean, required: true },
          topic: { type: String, default: null },
          sentiment: { type: Number, default: null },
          confidence: { type: Number, default: null },
          intent: { type: String, default: null },
        },
        { _id: false },
      ),
      default: null,
    },
    provider: { type: String, default: null },
    model: { type: String, default: null },
    promptVersion: { type: String, default: null },
    callIds: { type: [String], default: [] },
    tokensIn: { type: Number, default: 0 },
    tokensOut: { type: Number, default: 0 },
    cached: { type: Boolean, default: false },
    latencyMs: { type: Number, default: null },
    feedback: { type: String, enum: ['helpful', 'not_helpful', null], default: null },
    createdAt: { type: Date, required: true },
  },
  { collection: 'ai_chat_turns', versionKey: false, minimize: false },
);
chatTurnSchema.index({ workspaceId: 1, ticketId: 1, sourceMessageId: 1 }, { unique: true });
chatTurnSchema.index({ workspaceId: 1, createdAt: 1 });
/** The turn log expires like the AI call log (ADR-0010: metadata only, at most 90 days). */
export const AI_CHAT_TURN_TTL_DAYS = 90;
chatTurnSchema.index({ createdAt: 1 }, { expireAfterSeconds: AI_CHAT_TURN_TTL_DAYS * 86_400 });
chatTurnSchema.index(
  { workspaceId: 1, answerMessageId: 1 },
  { partialFilterExpression: { answerMessageId: { $type: 'objectId' } } },
);

export interface AiModels {
  triage: Model<AiTriageDoc>;
  drafts: Model<AiDraftDoc>;
  actions: Model<AgentActionDoc>;
  cache: Model<AiCacheDoc>;
  calls: Model<AiCallDoc>;
  verified: Model<AiVerifiedDocumentDoc>;
  chatTurns: Model<AiChatTurnDoc>;
}

function model<T>(connection: Connection, name: string, schema: Schema<T>): Model<T> {
  return (connection.models[name] as Model<T> | undefined) ?? connection.model<T>(name, schema);
}

export function aiModels(connection: Connection): AiModels {
  return {
    triage: model(connection, 'AiTriage', triageSchema),
    drafts: model(connection, 'AiDraft', draftSchema),
    actions: model(connection, 'AgentAction', actionSchema),
    cache: model(connection, 'AiCache', cacheSchema),
    calls: model(connection, 'AiCall', callSchema),
    verified: model(connection, 'AiVerifiedDocument', verifiedDocumentSchema),
    chatTurns: model(connection, 'AiChatTurn', chatTurnSchema),
  };
}

export const toObjectId = (id: string): ObjectId => new ObjectId(id);
export const isObjectIdString = (id: string): boolean => /^[a-f0-9]{24}$/.test(id);

export class AiRepository {
  readonly m: AiModels;
  private ready: Promise<void> | undefined;

  constructor(readonly connection: Connection) {
    this.m = aiModels(connection);
  }

  /** Collections and indexes (autoIndex is off in production; idempotency relies on them). */
  ensureIndexes(): Promise<void> {
    this.ready ??= ensureIndexes(this.connection, [
      this.m.triage,
      this.m.drafts,
      this.m.actions,
      this.m.cache,
      this.m.calls,
      this.m.verified,
      this.m.chatTurns,
    ] as unknown as never[]).catch((err: unknown) => {
      this.ready = undefined;
      throw err;
    });
    return this.ready;
  }

  // ---------------------------------------------------------------- cache

  async cacheLookup(ws: WorkspaceId, keys: readonly string[]): Promise<AiCacheDoc[]> {
    if (keys.length === 0) return [];
    return this.m.cache
      .find({ workspaceId: ws, key: op({ $in: [...keys] }) })
      .lean<AiCacheDoc[]>()
      .exec();
  }

  async cacheStore(ws: WorkspaceId, doc: Omit<AiCacheDoc, '_id' | 'workspaceId'>): Promise<void> {
    await this.m.cache.updateOne(
      { workspaceId: ws, key: doc.key },
      { $setOnInsert: { ...doc } },
      { upsert: true },
    );
  }

  // ---------------------------------------------------------------- call log

  async insertCall(ws: WorkspaceId, doc: Omit<AiCallDoc, '_id' | 'workspaceId'>): Promise<string> {
    const [created] = await this.m.calls.create([{ ...doc, workspaceId: ws }]);
    return String(created?._id);
  }

  async setCallCitations(
    ws: WorkspaceId,
    callId: string,
    citations: { total: number; valid: number },
  ): Promise<void> {
    await this.m.calls.updateOne(
      { workspaceId: ws, _id: toObjectId(callId) },
      { $set: { citations } },
    );
  }

  listCalls(
    ws: WorkspaceId,
    q: { before?: string; limit: number; purpose?: AiPurpose },
  ): Promise<AiCallDoc[]> {
    return this.m.calls
      .find({
        workspaceId: ws,
        ...(q.before ? { _id: op({ $lt: toObjectId(q.before) }) } : {}),
        ...(q.purpose ? { purpose: q.purpose } : {}),
      })
      .sort({ _id: -1 })
      .limit(q.limit)
      .lean<AiCallDoc[]>()
      .exec();
  }

  /** Applies a shorter retention window to existing entries at once. */
  async pruneCalls(ws: WorkspaceId, olderThan: Date): Promise<void> {
    await this.m.calls.deleteMany({ workspaceId: ws, createdAt: op({ $lt: olderThan }) });
  }

  // ---------------------------------------------------------------- AI-first chat turns

  /**
   * Records a turn; false when this visitor message already has a decision (idempotency), or
   * when the ticket is gone or in the trash (a job that ran into a delete or purge must not
   * leave a turn behind for an erased conversation).
   */
  async insertChatTurn(
    ws: WorkspaceId,
    doc: Omit<AiChatTurnDoc, '_id' | 'workspaceId'> & { _id?: ObjectId },
  ): Promise<boolean> {
    const live = await ticketingModels(this.connection)
      .tickets.exists({ workspaceId: ws, _id: doc.ticketId, deletedAt: null })
      .exec();
    if (!live) return false;
    try {
      await this.m.chatTurns.create([{ ...doc, workspaceId: ws }]);
      return true;
    } catch (err) {
      if (isMongoDuplicate(err)) return false;
      throw err;
    }
  }

  findChatTurn(
    ws: WorkspaceId,
    ticketId: string,
    sourceMessageId: string,
  ): Promise<AiChatTurnDoc | null> {
    return this.m.chatTurns
      .findOne({
        workspaceId: ws,
        ticketId: toObjectId(ticketId),
        sourceMessageId: toObjectId(sourceMessageId),
      })
      .lean<AiChatTurnDoc>()
      .exec();
  }

  /**
   * Turns a `superseded` record of this visitor message into the handover that followed (the
   * watchdog or sweep handed over a chat whose job only saw it as superseded).
   */
  async supersededToHandover(
    ws: WorkspaceId,
    ticketId: string,
    sourceMessageId: string,
    h: { reason: AiChatTurnDoc['reason']; gate: AiChatTurnDoc['gate'] },
  ): Promise<void> {
    await this.m.chatTurns.updateOne(
      {
        workspaceId: ws,
        ticketId: toObjectId(ticketId),
        sourceMessageId: toObjectId(sourceMessageId),
        decision: 'superseded',
      },
      { $set: { decision: 'handover', reason: h.reason, gate: h.gate } },
    );
  }

  /** Oldest first, at most `limit` (the summary card's turn log). */
  async listChatTurns(ws: WorkspaceId, ticketId: string, limit: number): Promise<AiChatTurnDoc[]> {
    const rows = await this.m.chatTurns
      .find({ workspaceId: ws, ticketId: toObjectId(ticketId) })
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit)
      .lean<AiChatTurnDoc[]>()
      .exec();
    return rows.reverse();
  }

  /** Visitor feedback on the turn that sent this answer. */
  async setChatFeedback(
    ws: WorkspaceId,
    ticketId: string,
    answerMessageId: string,
    feedback: 'helpful' | 'not_helpful',
  ): Promise<void> {
    await this.m.chatTurns.updateOne(
      {
        workspaceId: ws,
        ticketId: toObjectId(ticketId),
        answerMessageId: toObjectId(answerMessageId),
      },
      { $set: { feedback } },
    );
  }

  // ---------------------------------------------------------------- triage

  findTriage(ws: WorkspaceId, ticketId: string, session?: Session): Promise<AiTriageDoc | null> {
    return this.m.triage
      .findOne({ workspaceId: ws, ticketId: toObjectId(ticketId) }, null, withSession(session))
      .lean<AiTriageDoc>()
      .exec();
  }

  async saveTriage(
    ws: WorkspaceId,
    doc: Omit<AiTriageDoc, '_id' | 'workspaceId' | 'createdAt' | 'runs' | 'overrides'> & {
      newOverrides: TriageOverrideDoc[];
    },
    session?: Session,
  ): Promise<AiTriageDoc> {
    const { newOverrides, updatedAt, ticketId, ...fields } = doc;
    const saved = await this.m.triage
      .findOneAndUpdate(
        { workspaceId: ws, ticketId },
        {
          $set: { ...fields, updatedAt },
          $setOnInsert: { createdAt: updatedAt },
          $inc: { runs: 1 },
          ...(newOverrides.length > 0 ? { $push: { overrides: { $each: newOverrides } } } : {}),
        },
        { upsert: true, new: true, ...withSession(session) },
      )
      .lean<AiTriageDoc>();
    return saved;
  }

  async recordOverrides(
    ws: WorkspaceId,
    ticketId: string,
    set: Partial<Pick<AiTriageDoc, 'applied' | 'appliedValues'>>,
    overrides: TriageOverrideDoc[],
    now: Date,
  ): Promise<AiTriageDoc | null> {
    const flat: Record<string, unknown> = { updatedAt: now };
    Object.assign(flat, set);
    return this.m.triage
      .findOneAndUpdate(
        { workspaceId: ws, ticketId: toObjectId(ticketId) },
        { $set: flat, $push: { overrides: { $each: overrides } } },
        { new: true },
      )
      .lean<AiTriageDoc>();
  }

  // ---------------------------------------------------------------- drafts

  listDrafts(ws: WorkspaceId, ticketId: string, limit: number): Promise<AiDraftDoc[]> {
    return this.m.drafts
      .find({ workspaceId: ws, ticketId: toObjectId(ticketId) })
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit)
      .lean<AiDraftDoc[]>()
      .exec();
  }

  findDraft(
    ws: WorkspaceId,
    ticketId: string,
    draftId: string,
    session?: Session,
  ): Promise<AiDraftDoc | null> {
    return this.m.drafts
      .findOne(
        { workspaceId: ws, ticketId: toObjectId(ticketId), _id: toObjectId(draftId) },
        null,
        withSession(session),
      )
      .lean<AiDraftDoc>()
      .exec();
  }

  async insertDraft(
    ws: WorkspaceId,
    doc: Omit<AiDraftDoc, '_id' | 'workspaceId'>,
    session?: Session,
  ): Promise<AiDraftDoc> {
    const [created] = await this.m.drafts.create(
      [{ ...doc, workspaceId: ws }],
      withSession(session),
    );
    if (!created) throw new Error('draft insert returned nothing');
    return created.toObject();
  }

  /** Discards the ticket's pending drafts (a newer draft replaces them); returns their ids. */
  async supersedeDrafts(
    ws: WorkspaceId,
    ticketId: string,
    exceptId: ObjectId,
    now: Date,
    session?: Session,
  ): Promise<string[]> {
    const pending = await this.m.drafts
      .find(
        {
          workspaceId: ws,
          ticketId: toObjectId(ticketId),
          status: 'proposed',
          _id: op({ $ne: exceptId }),
        },
        { _id: 1 },
        withSession(session),
      )
      .lean<{ _id: ObjectId }[]>()
      .exec();
    if (pending.length === 0) return [];
    await this.m.drafts.updateMany(
      {
        workspaceId: ws,
        _id: op({ $in: pending.map((p) => p._id) }),
        status: 'proposed',
      },
      { $set: { status: 'discarded', outcome: 'superseded', updatedAt: now } },
      withSession(session),
    );
    return pending.map((p) => String(p._id));
  }

  /** Conditional transition (`from` -> fields): null when the draft is no longer in `from`. */
  transitionDraft(
    ws: WorkspaceId,
    draftId: string,
    from: AiDraftStatus,
    set: Partial<Omit<AiDraftDoc, '_id' | 'workspaceId'>>,
    session?: Session,
  ): Promise<AiDraftDoc | null> {
    return this.m.drafts
      .findOneAndUpdate(
        { workspaceId: ws, _id: toObjectId(draftId), status: from },
        { $set: set },
        { new: true, ...withSession(session) },
      )
      .lean<AiDraftDoc>()
      .exec();
  }

  // ---------------------------------------------------------------- actions

  listActions(ws: WorkspaceId, ticketId: string, limit: number): Promise<AgentActionDoc[]> {
    return this.m.actions
      .find({ workspaceId: ws, ticketId: toObjectId(ticketId) })
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit)
      .lean<AgentActionDoc[]>()
      .exec();
  }

  findAction(ws: WorkspaceId, actionId: string, session?: Session): Promise<AgentActionDoc | null> {
    return this.m.actions
      .findOne({ workspaceId: ws, _id: toObjectId(actionId) }, null, withSession(session))
      .lean<AgentActionDoc>()
      .exec();
  }

  /** Inserts proposals idempotently (one per key); returns the newly created ones. */
  async insertActions(
    ws: WorkspaceId,
    docs: Omit<AgentActionDoc, '_id' | 'workspaceId'>[],
    session?: Session,
  ): Promise<AgentActionDoc[]> {
    const created: AgentActionDoc[] = [];
    for (const doc of docs) {
      const r = await this.m.actions.updateOne(
        { workspaceId: ws, idempotencyKey: doc.idempotencyKey },
        { $setOnInsert: { ...doc } },
        { upsert: true, ...withSession(session) },
      );
      if (r.upsertedId) {
        created.push({ ...doc, _id: r.upsertedId, workspaceId: ws });
      }
    }
    return created;
  }

  /** Rejects every proposed or approved (not yet running) action: AI or tools were turned off. */
  async cancelPendingActions(ws: WorkspaceId, now: Date): Promise<number> {
    const r = await this.m.actions.updateMany(
      { workspaceId: ws, status: op({ $in: ['proposed', 'approved'] }) },
      { $set: { status: 'rejected', rejectReason: 'ai_or_tools_disabled', updatedAt: now } },
    );
    return r.modifiedCount;
  }

  transitionAction(
    ws: WorkspaceId,
    actionId: string,
    from: AgentActionStatus,
    set: Partial<Omit<AgentActionDoc, '_id' | 'workspaceId'>>,
    session?: Session,
  ): Promise<AgentActionDoc | null> {
    return this.m.actions
      .findOneAndUpdate(
        { workspaceId: ws, _id: toObjectId(actionId), status: from },
        { $set: set },
        { new: true, ...withSession(session) },
      )
      .lean<AgentActionDoc>()
      .exec();
  }

  // ---------------------------------------------------------------- verified policy articles

  listVerified(ws: WorkspaceId): Promise<AiVerifiedDocumentDoc[]> {
    return this.m.verified
      .find({ workspaceId: ws })
      .sort({ verifiedAt: -1 })
      .limit(500)
      .lean<AiVerifiedDocumentDoc[]>()
      .exec();
  }

  /** documentId -> verified version, for the given documents. */
  async verifiedVersions(
    ws: WorkspaceId,
    documentIds: readonly string[],
  ): Promise<Map<string, number>> {
    if (documentIds.length === 0) return new Map();
    const rows = await this.m.verified
      .find({ workspaceId: ws, documentId: op({ $in: [...documentIds] }) })
      .lean<AiVerifiedDocumentDoc[]>()
      .exec();
    return new Map(rows.map((r) => [r.documentId, r.docVersion]));
  }

  async upsertVerified(
    ws: WorkspaceId,
    doc: Omit<AiVerifiedDocumentDoc, '_id' | 'workspaceId'>,
  ): Promise<AiVerifiedDocumentDoc> {
    const saved = await this.m.verified
      .findOneAndUpdate(
        { workspaceId: ws, documentId: doc.documentId },
        { $set: { ...doc } },
        { upsert: true, new: true },
      )
      .lean<AiVerifiedDocumentDoc | null>()
      .exec();
    if (!saved) throw new Error('verified document upsert returned nothing');
    return saved;
  }

  async deleteVerified(ws: WorkspaceId, documentId: string): Promise<boolean> {
    const r = await this.m.verified.deleteOne({ workspaceId: ws, documentId }).exec();
    return r.deletedCount > 0;
  }
}
