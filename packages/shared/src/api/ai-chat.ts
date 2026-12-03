import * as z from 'zod';
import { isoDateTimeSchema, labelSchema } from '../common/primitives.js';

/*
 * AI-first widget chat with human handover (ADR-0019). The AI answers widget visitors only when
 * every sentence is grounded in the workspace's published, public KB and passes every check;
 * otherwise, or on request, the conversation goes to a person with a structured reason. This
 * file holds the vocabulary shared by tickets, widget and AI contracts (no imports from them, so
 * it can sit underneath all three).
 */

/**
 * State of an AI-first widget conversation (`ticket.aiChat.state`):
 * - `ai_active`: the AI assistant answers; hidden from the default inbox lists, no SLA yet.
 * - `ai_resolved`: resolved by the AI (confirmed by the visitor or assumed after idle time).
 * - `handed_over`: a person has the conversation; the AI never speaks in it again (sticky).
 */
export const AI_CHAT_STATES = ['ai_active', 'ai_resolved', 'handed_over'] as const;
export const aiChatStateSchema = z.enum(AI_CHAT_STATES);
export type AiChatState = z.infer<typeof aiChatStateSchema>;

/** Why the AI handed a conversation to a person. Set by code from a fixed list, never by model text. */
export const AI_HANDOVER_REASONS = [
  'customer_requested',
  'not_resolved',
  'sensitive_topic',
  'no_kb_match',
  'low_confidence',
  'needs_account_data',
  'grounding_failed',
  'injection_suspected',
  'negative_sentiment',
  'max_turns',
  'ai_budget',
  'high_traffic',
  'ai_unavailable',
  'ai_off',
  'attachment_sent',
  'agent_takeover',
] as const;
export const aiHandoverReasonSchema = z.enum(AI_HANDOVER_REASONS);
export type AiHandoverReason = z.infer<typeof aiHandoverReasonSchema>;

/** Short English label per reason, for chips, tooltips, snackbars and exports. */
export const AI_HANDOVER_REASON_LABELS: Readonly<Record<AiHandoverReason, string>> = {
  customer_requested: 'Customer asked for a person',
  not_resolved: 'Customer said the answer did not help',
  sensitive_topic: 'Sensitive topic',
  no_kb_match: 'No help article matched',
  low_confidence: 'AI was not confident',
  needs_account_data: 'Needs account-specific data',
  grounding_failed: 'Answer failed the source checks',
  injection_suspected: 'Suspected prompt injection',
  negative_sentiment: 'Customer seemed frustrated',
  max_turns: 'AI reply limit reached',
  ai_budget: 'AI budget used up',
  high_traffic: 'High traffic (AI paused for anonymous visitors)',
  ai_unavailable: 'AI unavailable or too slow',
  ai_off: 'AI answers are off',
  attachment_sent: 'Customer sent a file',
  agent_takeover: 'A teammate took over',
};

/** Which stage of the decision produced a turn's outcome (`rules` = free, code-only checks). */
export const AI_CHAT_GATES = [
  'rules',
  'budget',
  'retrieval',
  'model',
  'checks',
  'error',
  'visitor',
  'agent',
] as const;
export const aiChatGateSchema = z.enum(AI_CHAT_GATES);
export type AiChatGate = z.infer<typeof aiChatGateSchema>;

/**
 * How an AI-first conversation was resolved: the visitor pressed "Yes" (`visitor_confirmed`), or
 * no reply, feedback or handover followed an AI answer for the idle window (`assumed_idle`).
 * Reopening a resolved conversation reverses either.
 */
export const AI_RESOLVED_BY = ['visitor_confirmed', 'assumed_idle'] as const;
export const aiResolvedBySchema = z.enum(AI_RESOLVED_BY);
export type AiResolvedBy = z.infer<typeof aiResolvedBySchema>;

/** Minutes without a visitor reply after an AI answer before it counts as an assumed resolution. */
export const AI_CHAT_IDLE_RESOLVE_MINUTES = 30;

/** Inbox filter values (`ai` query, csv). Absent means every ticket except `active`. */
export const TICKET_AI_FILTERS = ['active', 'handed_over', 'resolved', 'none'] as const;
export const ticketAiFilterSchema = z.enum(TICKET_AI_FILTERS);
export type TicketAiFilter = z.infer<typeof ticketAiFilterSchema>;

/** Tags added at handover / AI resolution, so tag filters, saved views and exports work. */
export const AI_HANDOVER_TAG = 'ai-handover';
export const AI_RESOLVED_TAG = 'ai-resolved';

/**
 * Messages written in an AI-first chat: `answer` is an AI answer sent automatically (authorType
 * `ai`); the rest are fixed lines written by code (authorType `system`, rendered as event lines).
 */
export const AI_CHAT_MESSAGE_KINDS = [
  'answer',
  'intro',
  'handover',
  'resolved',
  'takeover',
  'notice',
] as const;
export const aiChatMessageKindSchema = z.enum(AI_CHAT_MESSAGE_KINDS);
export type AiChatMessageKind = z.infer<typeof aiChatMessageKindSchema>;

/** Help article an AI answer was grounded in. */
export const aiChatCitationSchema = z.object({
  documentId: z.string(),
  title: z.string(),
  anchor: z.string().nullable(),
});
export type AiChatCitation = z.infer<typeof aiChatCitationSchema>;

/** AI chat metadata on a thread message (null for every other message). */
export const messageAiChatSchema = z.object({
  kind: aiChatMessageKindSchema,
  /** `answer` only: up to 3 source articles (link to the KB editor; never raw links). */
  citations: z.array(aiChatCitationSchema).max(3),
  /**
   * The assistant name at the time the line was written (answer and intro: the name the visitor
   * saw). Absent on older messages: show "AI assistant".
   */
  assistantName: z.string().max(40).optional(),
});
export type MessageAiChat = z.infer<typeof messageAiChatSchema>;

/** Compact AI chat state carried on every ticket (null: not an AI-first conversation). */
export const aiChatSummarySchema = z.object({
  state: aiChatStateSchema,
  /** AI answers sent in this conversation. */
  turns: z.number().int().nonnegative(),
  handoverReason: aiHandoverReasonSchema.nullable(),
  handoverAt: isoDateTimeSchema.nullable(),
  resolvedBy: aiResolvedBySchema.nullable(),
});
export type AiChatSummary = z.infer<typeof aiChatSummarySchema>;

// ------------------------------------------------------------------ workspace settings

export const AI_ANSWERS_MAX_TURNS_DEFAULT = 3;
export const AI_ANSWERS_MAX_TURNS_MIN = 1;
export const AI_ANSWERS_MAX_TURNS_MAX = 5;
export const AI_ANSWERS_MAX_TOPICS = 12;
export const AI_ANSWERS_DEFAULT_ASSISTANT_NAME = 'AI assistant';
/** Time zone of the default AI hours (mode `always`, so it only labels the hours). */
export const AI_ANSWERS_DEFAULT_TIMEZONE = 'Asia/Kolkata';
/**
 * Version of the confirmation text an `ai.configure` member accepts when turning AI answers on
 * ("replies are sent without review, labelled as AI; visitor messages go to the AI provider with
 * personal data masked"). Recorded with the actor and time.
 */
export const AI_ANSWERS_CONFIRMATION_VERSION = '2026-12-01';

/** Why AI answers cannot be turned on (or have stopped) for a workspace. */
export const AI_ANSWERS_BLOCKERS = [
  'operator',
  'ai_disabled',
  'consent_outdated',
  'pii_redaction_off',
  'widget_disabled',
  'no_provider',
] as const;
export const aiAnswersBlockerSchema = z.enum(AI_ANSWERS_BLOCKERS);
export type AiAnswersBlocker = z.infer<typeof aiAnswersBlockerSchema>;

/** Free text shown in the widget: NFC, no control characters except newlines. */
export const widgetTextSchema = (max: number) =>
  z
    .string()
    .trim()
    .transform((v) => v.normalize('NFC'))
    .pipe(
      z
        .string()
        .max(max)
        .refine(
          (v) => !/[\p{Cc}‪-‮⁦-⁩]/u.test(v.replace(/\n/g, '')),
          'must not contain control characters',
        ),
    );

/**
 * A workspace sensitive topic: a visitor message containing one of the keywords (whole words,
 * case-insensitive), or the model classifying the question as this topic, hands over at once.
 */
export const sensitiveTopicSchema = z.object({
  id: z.string().regex(/^[a-z0-9_]{2,32}$/, 'use 2-32 lower-case letters, digits and underscores'),
  label: labelSchema(40),
  keywords: z
    .array(z.string().trim().toLowerCase().min(2).max(60))
    .max(40)
    .transform((k) => [...new Set(k)]),
  enabled: z.boolean(),
});
export type SensitiveTopic = z.infer<typeof sensitiveTopicSchema>;

/** Default topics, shipped enabled; tenants may edit keywords or disable them, never the fixed triggers. */
export const DEFAULT_SENSITIVE_TOPICS: readonly SensitiveTopic[] = [
  {
    id: 'billing_dispute',
    label: 'Billing dispute',
    keywords: [
      'chargeback',
      'charged twice',
      'double charged',
      'unauthorised charge',
      'unauthorized charge',
      'money deducted',
      'paisa kat gaya',
      'refund not received',
      'refund nahi aaya',
    ],
    enabled: true,
  },
  {
    id: 'legal',
    label: 'Legal',
    keywords: [
      'lawyer',
      'legal action',
      'sue',
      'court',
      'consumer forum',
      'legal notice',
      'police complaint',
    ],
    enabled: true,
  },
  {
    id: 'security',
    label: 'Account security',
    keywords: [
      'hacked',
      'compromised',
      'someone logged in',
      'unauthorized access',
      'unauthorised access',
      'phishing',
      'otp share',
      'fraud',
    ],
    enabled: true,
  },
  {
    id: 'privacy',
    label: 'Privacy and data requests',
    keywords: [
      'delete my data',
      'delete my account',
      'gdpr',
      'dpdp',
      'data export request',
      'personal data',
    ],
    enabled: true,
  },
  {
    id: 'safety',
    label: 'Safety and abuse',
    keywords: ['harass', 'threat', 'abuse', 'self-harm', 'suicide', 'unsafe'],
    enabled: true,
  },
];

const hhmmSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:mm (24 h)');

/** IANA time zone (`Asia/Kolkata`). */
const ianaTimeZoneSchema = z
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

/**
 * Team hours, used for the handover copy only (online: "connecting you"; offline: "we're back
 * at ..."). `day` 0 = Sunday ... 6 = Saturday; `end` after `start` (no overnight windows).
 */
export const widgetAiHoursSchema = z.object({
  mode: z.enum(['always', 'schedule']),
  timezone: ianaTimeZoneSchema,
  windows: z
    .array(
      z
        .object({ day: z.number().int().min(0).max(6), start: hhmmSchema, end: hhmmSchema })
        .refine((w) => w.end > w.start, { error: 'end must be after start', path: ['end'] }),
    )
    .max(14),
});
export type WidgetAiHours = z.infer<typeof widgetAiHoursSchema>;

/** Editable AI-answers settings of the chat widget. */
export const widgetAiAnswersSchema = z.object({
  /** Default false. Turning it on needs `ai.configure` and the current confirmation version. */
  enabled: z.boolean(),
  /** `everyone` (default) or only identity-verified visitors; others get the classic human chat. */
  audience: z.enum(['everyone', 'verified']),
  /** AI answers per conversation before it goes to a person (1-5, default 3). */
  maxTurns: z.number().int().min(AI_ANSWERS_MAX_TURNS_MIN).max(AI_ANSWERS_MAX_TURNS_MAX),
  /** Shown with a fixed "(AI)" suffix and AI chip that tenants cannot remove. */
  assistantName: labelSchema(40),
  /** `published`: published, public articles; `verified_only`: only articles verified in AI settings. */
  sourcesMode: z.enum(['published', 'verified_only']),
  /** Replaces the first sentence of the handover line (null: default copy). */
  handoverMessage: widgetTextSchema(280).nullable(),
  /** Replaces the offline handover line (null: default copy). */
  offlineMessage: widgetTextSchema(280).nullable(),
  sensitiveTopics: z
    .array(sensitiveTopicSchema)
    .max(AI_ANSWERS_MAX_TOPICS)
    .refine((t) => new Set(t.map((x) => x.id)).size === t.length, 'topic ids must be unique'),
  hours: widgetAiHoursSchema,
});
export type WidgetAiAnswers = z.infer<typeof widgetAiAnswersSchema>;

/** AI-answers settings as returned to the dashboard (with the enablement record). */
export const widgetAiAnswersSettingsSchema = widgetAiAnswersSchema.extend({
  enabledBy: z.string().nullable(),
  enabledAt: isoDateTimeSchema.nullable(),
  confirmationVersion: z.string().nullable(),
  /** The confirmation text version a new enablement must send. */
  currentConfirmationVersion: z.string(),
});
export type WidgetAiAnswersSettings = z.infer<typeof widgetAiAnswersSettingsSchema>;

/** Whether AI answers can run now; `blockedBy` lists every unmet precondition. */
export const widgetAiAnswersAvailabilitySchema = z.object({
  available: z.boolean(),
  blockedBy: z.array(aiAnswersBlockerSchema),
});
export type WidgetAiAnswersAvailability = z.infer<typeof widgetAiAnswersAvailabilitySchema>;

/** Partial update of the AI-answers settings (arrays and `hours` replace the stored value). */
export const updateWidgetAiAnswersSchema = widgetAiAnswersSchema
  .partial()
  .extend({
    /** Required when switching `enabled` from false to true: the confirmation text version shown. */
    confirmationVersion: z.string().max(40).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'nothing to update');
export type UpdateWidgetAiAnswers = z.infer<typeof updateWidgetAiAnswersSchema>;
