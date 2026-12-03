import * as z from 'zod';
import { isoDateTimeSchema, labelSchema, ulidSchema } from '../common/primitives.js';
import { workspaceParamsSchema } from '../workspaces/workspaces.schemas.js';
import { aiChatGateSchema, aiChatSummarySchema, aiHandoverReasonSchema } from './ai-chat.js';
import type { ApiContract } from './contracts.js';
import {
  messageResultSchema,
  messageTextSchema,
  objectIdSchema,
  tagSchema,
  ticketParamsSchema,
  ticketPrioritySchema,
  ticketSchema,
} from './tickets.js';

/*
 * Phase 5 AI contracts (ADR-0010): workspace AI settings and consent, triage, cited reply drafts,
 * agent tool proposals with human approval, tool configuration and the AI call log. Nothing an AI
 * produces leaves the system or changes a ticket without a member approving it, except triage
 * labels, which agents can override.
 */

// ------------------------------------------------------------------ settings

/** Generation providers in fallback order. Gemini and Workers AI need an explicit opt-in. */
export const AI_PROVIDERS = ['groq', 'gemini', 'workers-ai'] as const;
export const aiProviderSchema = z.enum(AI_PROVIDERS);
export type AiProvider = z.infer<typeof aiProviderSchema>;

/** Version of the AI data-processing consent text an owner/admin accepts to enable AI. */
export const AI_CONSENT_VERSION = '2026-11-30';

/** Default per-workspace triage taxonomy (configurable in the AI settings). */
export const DEFAULT_AI_CATEGORIES = [
  'billing',
  'technical',
  'account',
  'shipping',
  'refund',
  'feature_request',
  'other',
] as const;

/** Category slug of the triage taxonomy: lower-case letters, digits and underscores. */
export const aiCategorySchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z][a-z0-9_]{1,39}$/, 'use 2-40 lower-case letters, digits and underscores');

export const aiSettingsSchema = z.object({
  /**
   * Whether AI runs for this workspace now: the workspace enabled it with current consent AND the
   * deployment allows tenant AI (`operatorAllowed`).
   */
  enabled: z.boolean(),
  /**
   * Whether this deployment lets workspaces use AI at all (server switch
   * `AI_TENANT_ENABLE_ALLOWED`, off in production until the subprocessor legal review is signed
   * off). When false, enabling AI is refused (403 `AI_DISABLED_BY_OPERATOR`), no provider is
   * called even for workspaces that enabled it earlier, and their consent record is kept so AI
   * resumes once the operator allows it; show "AI is not available on this deployment".
   */
  operatorAllowed: z.boolean(),
  /** Who enabled AI, when, and which consent text version they accepted (null: never enabled). */
  consent: z
    .object({ by: ulidSchema.nullable(), at: isoDateTimeSchema, version: z.string() })
    .nullable(),
  /** The consent text version a new enablement must accept. */
  currentConsentVersion: z.string(),
  /** Providers the workspace allows, in fallback order (default `['groq']`). */
  providers: z.array(aiProviderSchema),
  geminiOptIn: z.boolean(),
  workersAiOptIn: z.boolean(),
  /** Who opted into each extra provider, when, and under which consent text (current opt-ins). */
  providerConsents: z.array(
    z.object({
      provider: z.enum(['gemini', 'workers-ai']),
      by: ulidSchema.nullable(),
      at: isoDateTimeSchema,
      version: z.string(),
    }),
  ),
  /** Classify new tickets and customer replies automatically. */
  autoTriage: z.boolean(),
  /** Draft a cited reply automatically after triage (manual drafting works regardless). */
  draftsEnabled: z.boolean(),
  /** Let drafts propose tool actions (each still needs approval). */
  toolsEnabled: z.boolean(),
  /** Mask personal data before any provider call (default on). */
  piiRedaction: z.boolean(),
  /** Days the AI call log keeps entries (1-90). */
  logRetentionDays: z.number().int(),
  categories: z.array(aiCategorySchema),
  /** Workspace guidance for triage priorities (e.g. "VIP customers are high"), or null. */
  priorityRubric: z.string().nullable(),
  /** Domains drafts may link to (and their subdomains), set by an admin. */
  linkDomains: z.array(z.string()),
  /** Domains derived from workspace settings (the widget's allowed origins), also allowed. */
  workspaceDomains: z.array(z.string()),
  /** Today's usage (UTC) against the workspace's daily quota of AI operations. */
  usage: z.object({
    day: z.string(),
    used: z.number().int(),
    dailyQuota: z.number().int(),
    tokensIn: z.number().int(),
    tokensOut: z.number().int(),
    /** Widget-originated operations: their own counter and slice, never charged to `used`. */
    widgetUsed: z.number().int(),
    widgetDailyQuota: z.number().int(),
  }),
  /** Providers the server has credentials for; others are skipped even when allowed. */
  configuredProviders: z.array(aiProviderSchema),
  updatedAt: isoDateTimeSchema.nullable(),
});
export type AiSettings = z.infer<typeof aiSettingsSchema>;

export const updateAiSettingsRequestSchema = z
  .object({
    enabled: z.boolean().optional(),
    /** Required when enabling: must equal `currentConsentVersion`. */
    consentVersion: z.string().max(40).optional(),
    providers: z
      .array(aiProviderSchema)
      .min(1)
      .max(3)
      .refine((p) => new Set(p).size === p.length, 'providers must be unique')
      .optional(),
    geminiOptIn: z.boolean().optional(),
    workersAiOptIn: z.boolean().optional(),
    autoTriage: z.boolean().optional(),
    draftsEnabled: z.boolean().optional(),
    toolsEnabled: z.boolean().optional(),
    piiRedaction: z.boolean().optional(),
    logRetentionDays: z.number().int().min(1).max(90).optional(),
    categories: z
      .array(aiCategorySchema)
      .min(2)
      .max(30)
      .refine((c) => new Set(c).size === c.length, 'categories must be unique')
      .optional(),
    /** Plain-text priority guidance shown to the triage model (null clears it). */
    priorityRubric: z.string().trim().max(1_000).nullable().optional(),
    /** Domains drafts may link to (subdomains included); replaces the list. */
    linkDomains: z
      .array(
        z
          .string()
          .trim()
          .toLowerCase()
          .regex(
            /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
            'must be a domain',
          ),
      )
      .max(50)
      .refine((d) => new Set(d).size === d.length, 'domains must be unique')
      .optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'provide at least one field');
export type UpdateAiSettingsRequest = z.infer<typeof updateAiSettingsRequestSchema>;

// ------------------------------------------------------------------ triage

/** `ticket.aiStatus` values written by the AI layer (null: AI never ran for the ticket). */
export const AI_STATUSES = ['pending', 'triaged', 'unavailable', 'quota_exceeded'] as const;
export type AiStatus = (typeof AI_STATUSES)[number];

export const AI_SENTIMENTS = ['negative', 'neutral', 'positive'] as const;
export const aiSentimentSchema = z.enum(AI_SENTIMENTS);
export type AiSentiment = z.infer<typeof aiSentimentSchema>;

/** ISO 639-1 language code (`en`, `de`, ...), or `und` when undetermined. */
export const languageCodeSchema = z
  .string()
  .regex(/^(?:[a-z]{2}|und)$/, 'must be an ISO 639-1 code');

export const TRIAGE_FIELDS = ['category', 'priority', 'sentiment', 'language'] as const;
export const triageFieldSchema = z.enum(TRIAGE_FIELDS);

export const aiTriageOverrideSchema = z.object({
  field: triageFieldSchema,
  /** The AI's value at the time of the override. */
  aiValue: z.string().nullable(),
  value: z.string().nullable(),
  by: ulidSchema.nullable(),
  /** `agent`: through the override endpoint; `ticket_edit`: the ticket field was edited directly. */
  source: z.enum(['agent', 'ticket_edit']),
  at: isoDateTimeSchema,
});

export const aiTriageSchema = z.object({
  ticketId: objectIdSchema,
  category: z.string().nullable(),
  priority: ticketPrioritySchema,
  sentiment: aiSentimentSchema,
  language: languageCodeSchema,
  /** One-sentence summary (PII placeholders re-inserted). */
  summary: z.string(),
  confidence: z.object({
    category: z.number().min(0).max(1),
    priority: z.number().min(0).max(1),
    sentiment: z.number().min(0).max(1),
    language: z.number().min(0).max(1),
  }),
  /** Which values were written to the ticket (confident and not overridden by a person). */
  applied: z.object({ category: z.boolean(), priority: z.boolean(), sentiment: z.boolean() }),
  /** Fields left unset because the model's confidence was too low (a person decides). */
  abstained: z.array(z.enum(['category', 'priority', 'sentiment'])),
  provider: aiProviderSchema,
  model: z.string(),
  promptVersion: z.string(),
  injectionSuspected: z.boolean(),
  overrides: z.array(aiTriageOverrideSchema),
  runs: z.number().int().positive(),
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});
export type AiTriage = z.infer<typeof aiTriageSchema>;

export const overrideTriageRequestSchema = z
  .object({
    category: aiCategorySchema.nullable().optional(),
    priority: ticketPrioritySchema.optional(),
    sentiment: aiSentimentSchema.optional(),
    language: languageCodeSchema.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'provide at least one field');
export type OverrideTriageRequest = z.infer<typeof overrideTriageRequestSchema>;

// ------------------------------------------------------------------ drafts

export const AI_DRAFT_STATUSES = ['proposed', 'approved', 'edited', 'sent', 'discarded'] as const;
export const aiDraftStatusSchema = z.enum(AI_DRAFT_STATUSES);
export type AiDraftStatus = z.infer<typeof aiDraftStatusSchema>;

export const AI_DRAFT_FLAGS = [
  /** Retrieval found nothing above the similarity floor, or the model declined: a person must answer. */
  'no_confident_answer',
  /** Factual sentences without a valid citation were removed from the body. */
  'uncited_claims',
  /** A citation pointed at a source that was not retrieved (removed from the body). */
  'invalid_citations',
  /** The ticket's sender failed email authentication; approval needs an explicit confirmation. */
  'unverified_sender',
  /** The customer text looks like a prompt-injection attempt; tool proposals were dropped. */
  'injection_suspected',
  /** A sentence contained a link, address, phone or domain found in neither the sources nor the ticket. */
  'unexpected_link',
  /** A cited sentence is not supported by the passage it cites (held back for review). */
  'unsupported_citation',
  /** A refund, credit, discount or approval promise that no cited source makes (held back). */
  'unsupported_commitment',
  /** A sentence asked for card data, a password or a one-time code (held back). */
  'credential_request',
  /** A retrieved passage looked like an injection attempt and was not offered to the model. */
  'suspicious_source',
  /** A cited sentence contradicts its passage (blocked: it cannot be sent as an AI reply). */
  'contradicted_source',
  /** A refund, credit, approval, timeline, price or account-action claim cites no verified policy. */
  'unverified_policy',
] as const;
export const aiDraftFlagSchema = z.enum(AI_DRAFT_FLAGS);
export type AiDraftFlag = z.infer<typeof aiDraftFlagSchema>;

export const aiDraftCitationSchema = z.object({
  /** The number used in the body, e.g. 2 for `[2]`. */
  n: z.number().int().positive(),
  chunkId: z.string(),
  documentId: z.string(),
  title: z.string(),
  anchor: z.string().nullable(),
  snippet: z.string(),
  similarity: z.number().nullable(),
  /** The article was marked "verified policy" by an admin at the cited version (always sent). */
  verified: z.boolean().optional(),
});

export const aiDraftSchema = z.object({
  id: objectIdSchema,
  ticketId: objectIdSchema,
  status: aiDraftStatusSchema,
  /** Proposed reply with [n] citations (empty when there is no confident answer). */
  body: z.string(),
  noConfidentAnswer: z.boolean(),
  flags: z.array(aiDraftFlagSchema),
  /**
   * Sentences held back from `body` by the ground check and output policy (index = sentence
   * position; 999 = draft-level injection signal). While any exist the draft needs review.
   */
  issues: z.array(
    z.object({
      index: z.number().int().nonnegative(),
      text: z.string(),
      reasons: z.array(
        z.enum([
          'uncited',
          'unsupported_citation',
          'unsupported_commitment',
          'credential_request',
          'unexpected_link',
          'injection_suspected',
          'contradicted',
          'unverified_policy_claim',
        ]),
      ),
    }),
  ),
  needsReview: z.boolean(),
  /** Issue indexes the approver acknowledged (null until approved). */
  acknowledgedIssues: z.array(z.number().int()).nullable(),
  /** Sources offered to the model (all retrieved passages, numbered as in the prompt). */
  citations: z.array(aiDraftCitationSchema),
  confidence: z.number().min(0).max(1).nullable(),
  grounding: z.object({
    factualSentences: z.number().int(),
    citedSentences: z.number().int(),
    /** Factual sentences without a valid citation, removed from `body` (draft-v3). */
    removedSentences: z.number().int(),
    citationMarkers: z.number().int(),
    validMarkers: z.number().int(),
  }),
  provider: aiProviderSchema.nullable(),
  model: z.string().nullable(),
  promptVersion: z.string(),
  /** How a person decided: sent as proposed, sent after editing, rejected, or replaced. */
  outcome: z.enum(['accepted', 'edited', 'rejected', 'superseded']).nullable(),
  finalText: z.string().nullable(),
  /** Levenshtein distance and ratio (distance / longer length) between body and finalText. */
  editDistance: z.number().int().nullable(),
  editRatio: z.number().min(0).max(1).nullable(),
  decidedBy: ulidSchema.nullable(),
  decidedAt: isoDateTimeSchema.nullable(),
  rejectReason: z.string().nullable(),
  sentMessageId: objectIdSchema.nullable(),
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});
export type AiDraft = z.infer<typeof aiDraftSchema>;

export const approveDraftRequestSchema = z.object({
  /** Edited reply; omit to send the proposed body as it is. */
  text: messageTextSchema.optional(),
  status: z.enum(['open', 'pending', 'resolved']).default('pending'),
  /** Required (true) when the ticket's sender is unverified. */
  confirmUnverifiedSender: z.boolean().default(false),
  /**
   * Issue indexes acknowledged by the approver. The policy checks run on the FINAL text: the
   * draft's issues when sending as proposed, or the issues found in `text` when edited (plus a
   * draft-level injection issue, index 999). Any unacknowledged issue gives 422 listing them.
   */
  acknowledgedIssues: z.array(z.number().int().nonnegative()).max(50).default([]),
  /** Send although the conversation moved on since the draft was written (newer messages). */
  acknowledgeStale: z.boolean().default(false),
});
export type ApproveDraftRequest = z.infer<typeof approveDraftRequestSchema>;

export const approveDraftResponseSchema = z.object({
  draft: aiDraftSchema,
  reply: messageResultSchema,
});
export type ApproveDraftResponse = z.infer<typeof approveDraftResponseSchema>;

export const rejectAiItemRequestSchema = z.object({ reason: labelSchema(500) });
export type RejectAiItemRequest = z.infer<typeof rejectAiItemRequestSchema>;

// ------------------------------------------------------------------ agent tools

export const AI_TOOLS = ['getOrderStatus', 'escalate', 'tagTicket'] as const;
export const aiToolSchema = z.enum(AI_TOOLS);
export type AiTool = z.infer<typeof aiToolSchema>;

/** Order reference a tool may look up: 3-64 letters, digits, `-` and `_`. */
export const orderIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/, 'must be 3-64 letters, digits, - or _');

/** Allowlisted tool calls and their argument schemas (anything else is discarded). */
export const aiToolCallSchema = z.discriminatedUnion('tool', [
  z.object({ tool: z.literal('getOrderStatus'), args: z.object({ orderId: orderIdSchema }) }),
  z.object({
    tool: z.literal('escalate'),
    args: z.object({
      priority: z.enum(['high', 'urgent']),
      reason: z.string().trim().min(1).max(300),
    }),
  }),
  z.object({
    tool: z.literal('tagTicket'),
    args: z.object({ tags: z.array(tagSchema).min(1).max(5) }),
  }),
]);
export type AiToolCall = z.infer<typeof aiToolCallSchema>;

export const AGENT_ACTION_STATUSES = [
  'proposed',
  'approved',
  'rejected',
  'executing',
  'succeeded',
  'failed',
] as const;
export const agentActionStatusSchema = z.enum(AGENT_ACTION_STATUSES);
export type AgentActionStatus = z.infer<typeof agentActionStatusSchema>;

export const agentActionSchema = z.object({
  id: objectIdSchema,
  ticketId: objectIdSchema,
  draftId: objectIdSchema.nullable(),
  tool: aiToolSchema,
  args: z.record(z.string(), z.unknown()),
  /** The model's one-line reason (untrusted text: display only). */
  rationale: z.string(),
  status: agentActionStatusSchema,
  /** The ticket's sender is unverified: approval needs `confirmUnverifiedSender`. */
  requiresConfirmation: z.boolean(),
  /** Short human-readable outcome of the execution (also added to the ticket as a note). */
  result: z.string().nullable(),
  error: z.string().nullable(),
  decidedBy: ulidSchema.nullable(),
  decidedAt: isoDateTimeSchema.nullable(),
  rejectReason: z.string().nullable(),
  executedAt: isoDateTimeSchema.nullable(),
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});
export type AgentAction = z.infer<typeof agentActionSchema>;

export const approveActionRequestSchema = z.object({
  confirmUnverifiedSender: z.boolean().default(false),
});
export type ApproveActionRequest = z.infer<typeof approveActionRequestSchema>;

// ------------------------------------------------------------------ AI-first widget chat (ADR-0019)

export const AI_CHAT_TURN_DECISIONS = ['answered', 'handover', 'superseded'] as const;
export const AI_CHAT_JUDGE_RESULTS = ['supported', 'failed', 'unavailable', 'skipped'] as const;

/** One AI decision on one visitor message (no prompt or sentence text is ever stored). */
export const aiChatTurnSchema = z.object({
  /**
   * AI turn number: AI answers already sent in the conversation + 1 when the decision was made
   * (several visitor messages can share a number: superseded ones, then the one decided).
   */
  turn: z.number().int(),
  at: isoDateTimeSchema,
  decision: z.enum(AI_CHAT_TURN_DECISIONS),
  reason: aiHandoverReasonSchema.nullable(),
  gate: aiChatGateSchema,
  /** Articles retrieved for this turn (the ones shown to the visitor when answered). */
  articles: z.array(
    z.object({
      documentId: z.string(),
      title: z.string(),
      anchor: z.string().nullable(),
      similarity: z.number(),
      verified: z.boolean(),
    }),
  ),
  answerMessageId: objectIdSchema.nullable(),
  feedback: z.enum(['helpful', 'not_helpful']).nullable(),
  checks: z.object({
    sentences: z.number().int().nonnegative(),
    /** Check names that held a sentence back (`uncited`, `unsupported_citation`, ...). */
    heldBack: z.array(z.string()),
    judge: z.enum(AI_CHAT_JUDGE_RESULTS),
  }),
  latencyMs: z.number().int().nullable(),
});
export type AiChatTurn = z.infer<typeof aiChatTurnSchema>;

/**
 * The AI summary card on an AI-first widget conversation. Model-derived text (`intent`) is AI
 * output from customer text: render as plain text, never as links or HTML. Masked personal data
 * shows as type labels (`[email]`, `[phone]`).
 */
export const aiChatDetailSchema = aiChatSummarySchema.extend({
  handover: z
    .object({
      reason: aiHandoverReasonSchema,
      at: isoDateTimeSchema,
      gate: aiChatGateSchema,
      /** The phrase that triggered a rule (at most 60 characters), e.g. "agent se baat". */
      matched: z.string().nullable(),
    })
    .nullable(),
  resolvedAt: isoDateTimeSchema.nullable(),
  startedAt: isoDateTimeSchema,
  summary: z.object({
    /** AI summary of the customer's messages (at most 120 characters), or null. */
    intent: z.string().nullable(),
    /** From the last model turn; -1 (negative) to 1 (positive). */
    sentiment: z.number().min(-1).max(1).nullable(),
    /** Sensitive topic id, when one triggered or the model classified one. */
    topic: z.string().nullable(),
    visitorVerified: z.boolean(),
    /** Left by an anonymous visitor after handover; unverified. */
    followUpEmail: z.string().nullable(),
  }),
  /** Oldest first (at most 20). */
  turnLog: z.array(aiChatTurnSchema),
});
export type AiChatDetail = z.infer<typeof aiChatDetailSchema>;

export const ticketAiResponseSchema = z.object({
  aiEnabled: z.boolean(),
  aiStatus: z.string().nullable(),
  triage: aiTriageSchema.nullable(),
  /** Newest first (at most 20). */
  drafts: z.array(aiDraftSchema),
  /** Newest first (at most 50). */
  actions: z.array(agentActionSchema),
  /** AI-first widget chat card; null when the AI never had this conversation. */
  chat: aiChatDetailSchema.nullable(),
});
export type TicketAiResponse = z.infer<typeof ticketAiResponseSchema>;

// ------------------------------------------------------------------ tool configuration

export const orderStatusToolSchema = z.object({
  tool: z.literal('getOrderStatus'),
  enabled: z.boolean(),
  endpointUrl: z.string().nullable(),
  /** Only this host may be called (derived from the endpoint URL). */
  allowedHost: z.string().nullable(),
  timeoutMs: z.number().int(),
  /** A signing secret exists (it is shown once, when created or rotated). */
  hasSigningSecret: z.boolean(),
  updatedAt: isoDateTimeSchema.nullable(),
});
export type OrderStatusTool = z.infer<typeof orderStatusToolSchema>;

export const aiToolListResponseSchema = z.object({ tools: z.array(orderStatusToolSchema) });

export const upsertOrderStatusToolRequestSchema = z.object({
  /** HTTPS endpoint (http is accepted outside production only). */
  endpointUrl: z
    .url({ protocol: /^https?$/ })
    .max(500)
    .refine((u) => {
      try {
        const url = new URL(u);
        return !url.username && !url.password;
      } catch {
        return false;
      }
    }, 'must not contain credentials'),
  enabled: z.boolean().default(true),
  timeoutMs: z.number().int().min(500).max(10_000).default(5_000),
  /** Generate a new signing secret (always generated when none exists). */
  rotateSecret: z.boolean().default(false),
});
export type UpsertOrderStatusToolRequest = z.infer<typeof upsertOrderStatusToolRequestSchema>;

export const upsertOrderStatusToolResponseSchema = z.object({
  tool: orderStatusToolSchema,
  /** The new signing secret: returned once, store it in the receiving service. */
  signingSecret: z.string().nullable(),
});

// ------------------------------------------------------------------ AI call log

/**
 * `verify`: the entailment judge for cited sentences (drafts and chat answers); `chat`: an
 * AI-first widget answer (ADR-0019).
 */
export const AI_PURPOSES = ['triage', 'draft', 'verify', 'chat'] as const;
export const aiPurposeSchema = z.enum(AI_PURPOSES);
export type AiPurpose = z.infer<typeof aiPurposeSchema>;

export const AI_CALL_OUTCOMES = [
  'ok',
  'cached',
  'invalid_output',
  'unavailable',
  'quota_exceeded',
] as const;
export const AI_ATTEMPT_OUTCOMES = [
  'ok',
  'timeout',
  'rate_limited',
  'server_error',
  'network_error',
  'auth_error',
  'bad_request',
  'invalid_output',
  'circuit_open',
  'budget_exhausted',
] as const;

export const aiCallSchema = z.object({
  id: objectIdSchema,
  purpose: aiPurposeSchema,
  ticketId: objectIdSchema.nullable(),
  promptVersion: z.string(),
  provider: aiProviderSchema.nullable(),
  model: z.string().nullable(),
  outcome: z.enum(AI_CALL_OUTCOMES),
  attempts: z.array(
    z.object({
      provider: aiProviderSchema,
      model: z.string(),
      outcome: z.enum(AI_ATTEMPT_OUTCOMES),
      latencyMs: z.number().int(),
      status: z.number().int().nullable(),
    }),
  ),
  tokensIn: z.number().int(),
  tokensOut: z.number().int(),
  latencyMs: z.number().int(),
  redaction: z.object({
    applied: z.boolean(),
    counts: z.record(z.string(), z.number().int()),
  }),
  citations: z.object({ total: z.number().int(), valid: z.number().int() }).nullable(),
  requestId: z.string().nullable(),
  createdAt: isoDateTimeSchema,
  expiresAt: isoDateTimeSchema,
});
export type AiCall = z.infer<typeof aiCallSchema>;

export const aiCallListQuerySchema = z.object({
  before: objectIdSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  purpose: aiPurposeSchema.optional(),
});
export type AiCallListQuery = z.infer<typeof aiCallListQuerySchema>;

export const aiCallListResponseSchema = z.object({
  calls: z.array(aiCallSchema),
  nextBefore: objectIdSchema.nullable(),
});
export type AiCallListResponse = z.infer<typeof aiCallListResponseSchema>;

// ------------------------------------------------------------------ realtime payloads

/** Data of the `ai.*` SSE events (compact; fetch `/tickets/:id/ai` for the content). */
export const aiTriageEventSchema = z.object({
  ticketId: objectIdSchema,
  category: z.string().nullable(),
  priority: ticketPrioritySchema,
  sentiment: aiSentimentSchema,
  language: languageCodeSchema,
});
export const aiDraftEventSchema = z.object({
  ticketId: objectIdSchema,
  draftId: objectIdSchema,
  status: aiDraftStatusSchema,
  noConfidentAnswer: z.boolean(),
  flags: z.array(aiDraftFlagSchema),
});
export const aiActionEventSchema = z.object({
  ticketId: objectIdSchema,
  actionId: objectIdSchema,
  tool: aiToolSchema,
  status: agentActionStatusSchema,
});

// ------------------------------------------------------------------ routes

export const ticketDraftParamsSchema = ticketParamsSchema.extend({ draftId: objectIdSchema });
export const ticketActionParamsSchema = ticketParamsSchema.extend({ actionId: objectIdSchema });
const queuedResponseSchema = z.object({ queued: z.literal(true) });

function contract<const C extends ApiContract>(c: C): C {
  return c;
}

const WS = '/api/v1/workspaces/:workspaceId';
const TICKET_AI = `${WS}/tickets/:ticketId/ai`;

/**
 * Phase 5 routes. Signed-in members only (API keys cannot approve or configure AI). Viewers read;
 * agents approve drafts and actions; owners and admins configure AI and tools.
 */
// ------------------------------------------------------------------ verified policy articles

/** A KB article an admin marked "verified policy" (valid for the version that was verified). */
export const aiVerifiedDocumentSchema = z.object({
  documentId: z.string(),
  title: z.string(),
  /** Article version that was verified; a later edit makes it unverified again. */
  docVersion: z.number().int(),
  /** The article's current version still equals `docVersion`. */
  current: z.boolean(),
  /** The article came from an uploaded file (shown as provenance). */
  uploaded: z.boolean(),
  verifiedBy: ulidSchema.nullable(),
  verifiedAt: isoDateTimeSchema,
});
export type AiVerifiedDocument = z.infer<typeof aiVerifiedDocumentSchema>;

export const listAiVerifiedDocumentsResponseSchema = z.object({
  documents: z.array(aiVerifiedDocumentSchema),
});

export const aiVerifiedDocumentParamsSchema = workspaceParamsSchema.extend({
  documentId: z.string().regex(/^[a-f0-9]{24}$/),
});

export const AI_CONTRACTS = {
  listAiVerifiedDocuments: contract({
    operationId: 'listAiVerifiedDocuments',
    method: 'get',
    path: `${WS}/ai/verified-documents`,
    summary:
      'KB articles marked "verified policy": drafts may state refunds, credits, approvals, timelines, prices and account actions from these without a review flag.',
    tag: 'ai',
    auth: 'bearer',
    permission: 'ai.configure',
    params: workspaceParamsSchema,
    responses: { 200: listAiVerifiedDocumentsResponseSchema },
  }),
  verifyAiDocument: contract({
    operationId: 'verifyAiDocument',
    method: 'put',
    path: `${WS}/ai/verified-documents/:documentId`,
    summary:
      'Mark a KB article as verified policy at its current version (audited). Editing the article makes it unverified again.',
    tag: 'ai',
    auth: 'bearer',
    permission: 'ai.configure',
    params: aiVerifiedDocumentParamsSchema,
    responses: { 200: aiVerifiedDocumentSchema },
    errors: [404],
  }),
  unverifyAiDocument: contract({
    operationId: 'unverifyAiDocument',
    method: 'delete',
    path: `${WS}/ai/verified-documents/:documentId`,
    summary: 'Remove the verified-policy mark from a KB article (audited).',
    tag: 'ai',
    auth: 'bearer',
    permission: 'ai.configure',
    params: aiVerifiedDocumentParamsSchema,
    responses: { 204: null },
    errors: [404],
  }),
  getAiSettings: contract({
    operationId: 'getAiSettings',
    method: 'get',
    path: `${WS}/ai/settings`,
    summary: 'AI settings, consent record, allowed providers and today’s usage.',
    tag: 'ai',
    auth: 'bearer',
    permission: 'drafts.read',
    params: workspaceParamsSchema,
    responses: { 200: aiSettingsSchema },
  }),
  updateAiSettings: contract({
    operationId: 'updateAiSettings',
    method: 'patch',
    path: `${WS}/ai/settings`,
    summary:
      'Change AI settings. Enabling AI records consent (actor, time, consent version) and needs `consentVersion`; Gemini and Workers AI need their opt-in.',
    tag: 'ai',
    auth: 'bearer',
    permission: 'ai.configure',
    params: workspaceParamsSchema,
    body: updateAiSettingsRequestSchema,
    responses: { 200: aiSettingsSchema },
  }),
  listAiTools: contract({
    operationId: 'listAiTools',
    method: 'get',
    path: `${WS}/ai/tools`,
    summary: 'Configured agent tools (signing secrets are never returned).',
    tag: 'ai',
    auth: 'bearer',
    permission: 'tools.configure',
    params: workspaceParamsSchema,
    responses: { 200: aiToolListResponseSchema },
  }),
  upsertOrderStatusTool: contract({
    operationId: 'upsertOrderStatusTool',
    method: 'put',
    path: `${WS}/ai/tools/get-order-status`,
    summary:
      'Configure the getOrderStatus endpoint (HTTPS, public host only). Requests are signed with a per-workspace secret, shown once.',
    tag: 'ai',
    auth: 'bearer',
    permission: 'tools.configure',
    params: workspaceParamsSchema,
    body: upsertOrderStatusToolRequestSchema,
    responses: { 200: upsertOrderStatusToolResponseSchema },
    errors: [503],
  }),
  listAiCalls: contract({
    operationId: 'listAiCalls',
    method: 'get',
    path: `${WS}/ai/calls`,
    summary:
      'AI call log (metadata only: purpose, provider, model, tokens, latency, redaction, citations, outcome), newest first.',
    tag: 'ai',
    auth: 'bearer',
    permission: 'audit.read',
    params: workspaceParamsSchema,
    query: aiCallListQuerySchema,
    responses: { 200: aiCallListResponseSchema },
  }),
  getTicketAi: contract({
    operationId: 'getTicketAi',
    method: 'get',
    path: TICKET_AI,
    summary: 'Triage, drafts and proposed actions of a ticket.',
    tag: 'ai',
    auth: 'bearer',
    permission: 'drafts.read',
    params: ticketParamsSchema,
    responses: { 200: ticketAiResponseSchema },
  }),
  takeOverAiChat: contract({
    operationId: 'takeOverAiChat',
    method: 'post',
    path: `${TICKET_AI}/chat/take-over`,
    summary:
      'Take an AI-first widget chat from the AI assistant: it stops answering, the SLA starts now and the visitor sees that a teammate joined (409 AI_CHAT_NOT_ACTIVE when the AI does not hold it: neither answering nor resolved by it).',
    tag: 'ai',
    auth: 'bearer',
    permission: 'messages.reply',
    params: ticketParamsSchema,
    responses: { 200: ticketSchema },
    errors: [409],
  }),
  runTicketTriage: contract({
    operationId: 'runTicketTriage',
    method: 'post',
    path: `${TICKET_AI}/triage`,
    summary: 'Queue a fresh triage of the ticket (counts against the daily AI quota).',
    tag: 'ai',
    auth: 'bearer',
    permission: 'tickets.update',
    params: ticketParamsSchema,
    responses: { 202: queuedResponseSchema },
    errors: [409, 429],
  }),
  overrideTicketTriage: contract({
    operationId: 'overrideTicketTriage',
    method: 'put',
    path: `${TICKET_AI}/triage`,
    summary:
      'Correct the triage (recorded as feedback for evals); category and priority are applied to the ticket.',
    tag: 'ai',
    auth: 'bearer',
    permission: 'tickets.update',
    params: ticketParamsSchema,
    body: overrideTriageRequestSchema,
    responses: { 200: aiTriageSchema },
    errors: [409],
  }),
  generateDraft: contract({
    operationId: 'generateAiDraft',
    method: 'post',
    path: `${TICKET_AI}/drafts`,
    summary:
      'Queue a new cited reply draft (replaces a pending one; counts against the daily AI quota). Drafts are never sent without approval.',
    tag: 'ai',
    auth: 'bearer',
    permission: 'drafts.approve',
    params: ticketParamsSchema,
    responses: { 202: queuedResponseSchema },
    errors: [409, 429],
  }),
  approveDraft: contract({
    operationId: 'approveAiDraft',
    method: 'post',
    path: `${TICKET_AI}/drafts/:draftId/approve`,
    summary:
      'Send a proposed draft, optionally edited, through the normal reply path. Unverified senders need `confirmUnverifiedSender`.',
    tag: 'ai',
    auth: 'bearer',
    permission: 'drafts.approve',
    params: ticketDraftParamsSchema,
    body: approveDraftRequestSchema,
    responses: { 200: approveDraftResponseSchema },
    errors: [409, 422, 503],
  }),
  rejectDraft: contract({
    operationId: 'rejectAiDraft',
    method: 'post',
    path: `${TICKET_AI}/drafts/:draftId/reject`,
    summary: 'Discard a proposed draft with a reason.',
    tag: 'ai',
    auth: 'bearer',
    permission: 'drafts.approve',
    params: ticketDraftParamsSchema,
    body: rejectAiItemRequestSchema,
    responses: { 200: aiDraftSchema },
    errors: [409],
  }),
  approveAction: contract({
    operationId: 'approveAgentAction',
    method: 'post',
    path: `${TICKET_AI}/actions/:actionId/approve`,
    summary:
      'Approve a proposed tool action; it then runs as a job (audited) and its result is added as an internal note.',
    tag: 'ai',
    auth: 'bearer',
    permission: 'agentActions.approve',
    params: ticketActionParamsSchema,
    body: approveActionRequestSchema,
    responses: { 200: agentActionSchema },
    errors: [409],
  }),
  rejectAction: contract({
    operationId: 'rejectAgentAction',
    method: 'post',
    path: `${TICKET_AI}/actions/:actionId/reject`,
    summary: 'Reject a proposed tool action with a reason.',
    tag: 'ai',
    auth: 'bearer',
    permission: 'agentActions.approve',
    params: ticketActionParamsSchema,
    body: rejectAiItemRequestSchema,
    responses: { 200: agentActionSchema },
    errors: [409],
  }),
} as const satisfies Record<string, ApiContract>;
