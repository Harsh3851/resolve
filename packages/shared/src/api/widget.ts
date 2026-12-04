import * as z from 'zod';
import {
  acceptedResponseSchema,
  emailSchema,
  isoDateTimeSchema,
  labelSchema,
  ulidSchema,
} from '../common/primitives.js';
import { workspaceParamsSchema } from '../workspaces/workspaces.schemas.js';
import {
  aiChatCitationSchema,
  aiHandoverReasonSchema,
  updateWidgetAiAnswersSchema,
  widgetAiAnswersAvailabilitySchema,
  widgetAiAnswersSettingsSchema,
  widgetTextSchema,
} from './ai-chat.js';
import { ATTACHMENT_LIMITS } from './attachment-text.js';
import type { ApiContract } from './contracts.js';
import { attachmentDownloadQuerySchema, objectIdSchema, ticketStatusSchema } from './tickets.js';

/*
 * Phase 7: the embeddable chat widget. Two surfaces:
 * - Dashboard settings under /workspaces/:workspaceId/widget (members, `channels.manage`).
 * - The public widget API under /api/v1/widget, called cross-origin from customers' sites. It
 *   authenticates with the workspace's publishable key (config, session start) or a signed
 *   visitor token (everything else), only from the workspace's allowed origins. Widget
 *   credentials never work on any dashboard route.
 */

/** Publishable widget key: `rs_pk_<workspace ULID>_<128-bit random, base64url>`. Not a secret. */
export const WIDGET_KEY_PREFIX = 'rs_pk_';
export const widgetPublicKeySchema = z
  .string()
  .regex(/^rs_pk_[0-9A-HJKMNP-TV-Z]{26}_[A-Za-z0-9_-]{22}$/, 'must be a widget key')
  .meta({ example: 'rs_pk_01JDZ8Q6V3C2M4X7Y9B0N1P2R3_q3ZbV9k2T1nX0aPpLmR4sQ' });

/** Visitor token: `v1.<payload base64url>.<HMAC-SHA256 base64url>` (opaque to clients). */
export const widgetVisitorTokenSchema = z.string().min(20).max(1024);

export const WIDGET_MAX_ORIGINS = 20;
export const WIDGET_MESSAGE_MAX_CHARS = 4_000;
/** Caption of an attachment message (a multipart text field, so shorter than a message). */
export const WIDGET_ATTACHMENT_CAPTION_MAX_CHARS = 1_000;

/**
 * An allowed origin: `scheme://host[:port]` only (no path, query or wildcard). https, or http
 * for localhost / 127.0.0.1 during development. Normalised to the URL's `origin`.
 */
export const widgetOriginSchema = z
  .string()
  .trim()
  .max(255)
  .transform((value, ctx) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'must be an origin such as https://example.com' });
      return z.NEVER;
    }
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
      ctx.addIssue({ code: 'custom', message: 'must use https (http only for localhost)' });
      return z.NEVER;
    }
    if (url.username || url.password || (url.pathname !== '/' && url.pathname !== '')) {
      ctx.addIssue({ code: 'custom', message: 'must not contain a path or credentials' });
      return z.NEVER;
    }
    if (url.search || url.hash || value.includes('*')) {
      ctx.addIssue({ code: 'custom', message: 'must not contain a query, fragment or wildcard' });
      return z.NEVER;
    }
    return url.origin;
  });

export const WIDGET_IDENTITY_MODES = ['off', 'optional', 'required'] as const;
export const widgetIdentityModeSchema = z.enum(WIDGET_IDENTITY_MODES);
export type WidgetIdentityMode = z.infer<typeof widgetIdentityModeSchema>;

export const widgetAccentSchema = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, 'must be a #rrggbb colour')
  .transform((v) => v.toLowerCase());
export const widgetLocaleSchema = z
  .string()
  .regex(/^[a-z]{2}(-[A-Z]{2})?$/, 'must be a language tag such as en or en-IN');
export const widgetPositionSchema = z.enum(['right', 'left']);

// ------------------------------------------------------------------ dashboard settings

export const widgetSettingsSchema = z.object({
  enabled: z.boolean(),
  /** Paste into the snippet; null until the widget is first enabled. Public by design. */
  publicKey: z.string().nullable(),
  allowedOrigins: z.array(z.string()),
  title: z.string(),
  greeting: z.string(),
  accentColor: z.string(),
  position: widgetPositionSchema,
  locale: z.string(),
  /** Suggest public, published KB articles before a chat starts (Phase 4 search). */
  kbSuggestions: z.boolean(),
  identity: z.object({
    mode: widgetIdentityModeSchema,
    /** Whether an identity-verification secret exists (the secret itself is shown once). */
    secretSet: z.boolean(),
    secretRotatedAt: isoDateTimeSchema.nullable(),
  }),
  /** AI answers first, hands over to a person (ADR-0019). Changing `enabled` needs `ai.configure`. */
  aiAnswers: widgetAiAnswersSettingsSchema,
  /** Whether AI answers can run now (operator switch, AI settings, consent, masking, widget). */
  aiAnswersAvailability: widgetAiAnswersAvailabilitySchema,
  updatedAt: isoDateTimeSchema.nullable(),
});
export type WidgetSettings = z.infer<typeof widgetSettingsSchema>;

export const updateWidgetSettingsRequestSchema = z
  .object({
    enabled: z.boolean(),
    allowedOrigins: z
      .array(widgetOriginSchema)
      .max(WIDGET_MAX_ORIGINS)
      .transform((list) => [...new Set(list)]),
    title: labelSchema(60),
    greeting: widgetTextSchema(280),
    accentColor: widgetAccentSchema,
    position: widgetPositionSchema,
    locale: widgetLocaleSchema,
    kbSuggestions: z.boolean(),
    identityMode: widgetIdentityModeSchema,
    /**
     * Partial AI-answers settings. Turning `enabled` on needs `ai.configure`, the current
     * `confirmationVersion` and availability (422 `AI_ANSWERS_UNAVAILABLE` with `blockedBy`).
     */
    aiAnswers: updateWidgetAiAnswersSchema,
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'nothing to update');
export type UpdateWidgetSettingsRequest = z.infer<typeof updateWidgetSettingsRequestSchema>;

/** The identity-verification secret is returned exactly once; only ciphertext is stored. */
export const widgetIdentitySecretResponseSchema = z.object({
  secret: z.string(),
  settings: widgetSettingsSchema,
});

export const widgetTicketTypingParamsSchema = z.object({
  workspaceId: ulidSchema,
  ticketId: objectIdSchema,
});

// ------------------------------------------------------------------ public widget API

export const widgetKeyQuerySchema = z.object({ key: widgetPublicKeySchema });

export const widgetPublicConfigSchema = z.object({
  title: z.string(),
  greeting: z.string(),
  accentColor: z.string(),
  position: widgetPositionSchema,
  locale: z.string(),
  kbSuggestions: z.boolean(),
  identityMode: widgetIdentityModeSchema,
  /**
   * AI answers: `enabled` when the AI assistant may answer this visitor's new conversation
   * (all switches on). The widget shows `{assistantName} (AI)`; the suffix and chip are fixed.
   */
  ai: z.object({ enabled: z.boolean(), assistantName: z.string() }),
});
export type WidgetPublicConfig = z.infer<typeof widgetPublicConfigSchema>;

/**
 * Identity verification: the company's backend computes
 * `hex(HMAC-SHA256(identitySecret, email + "|" + expires))` for its signed-in user on every page
 * view and passes email, expires and signature to the page.
 */
export const widgetIdentitySchema = z.object({
  email: emailSchema,
  name: labelSchema(80).optional(),
  signature: z.string().regex(/^[a-f0-9]{64}$/i, 'must be a hex HMAC-SHA256'),
  /**
   * Expiry (Unix seconds, in the future and at most 24 h ahead, 5 minutes of clock skew
   * tolerated), covered by the signature, so a leaked page stops working. A signature without
   * it identifies no one: an anonymous session in `optional` mode, 401
   * `IDENTITY_EXPIRY_REQUIRED` in `required` mode (kept optional in the schema for that).
   */
  expires: z.number().int().positive().optional(),
});

export const createWidgetSessionRequestSchema = z.object({
  key: widgetPublicKeySchema,
  /** Optional display name an anonymous visitor typed. */
  name: labelSchema(80).optional(),
  identity: widgetIdentitySchema.optional(),
  /**
   * The visitor's previous token for this workspace (even expired, up to 7 days): a returning
   * visitor keeps priority while the widget is in slow mode.
   */
  previousToken: widgetVisitorTokenSchema.optional(),
});
export type CreateWidgetSessionRequest = z.infer<typeof createWidgetSessionRequestSchema>;

/** `ai`: the AI assistant answers (show "Talk to a person"); `human`: the support team has it. */
export const WIDGET_CONVERSATION_MODES = ['ai', 'human'] as const;
export const widgetConversationModeSchema = z.enum(WIDGET_CONVERSATION_MODES);
export type WidgetConversationMode = z.infer<typeof widgetConversationModeSchema>;

export const widgetConversationSchema = z.object({
  id: objectIdSchema,
  status: ticketStatusSchema,
  createdAt: isoDateTimeSchema,
  mode: widgetConversationModeSchema,
  /** Why the AI handed over (null while the AI answers or for classic conversations). */
  handoverReason: aiHandoverReasonSchema.nullable(),
  /**
   * The (unverified) follow-up email an anonymous visitor left after handover, or null. The form
   * is offered only to anonymous visitors in `human` mode after an AI handover, while
   * `followUpEmailChangesLeft > 0`.
   */
  followUpEmail: z.string().nullable(),
  followUpEmailChangesLeft: z.number().int().nonnegative(),
});
export type WidgetConversation = z.infer<typeof widgetConversationSchema>;

export const widgetSessionResponseSchema = z.object({
  token: widgetVisitorTokenSchema,
  expiresAt: isoDateTimeSchema,
  visitorId: z.string(),
  identity: z.object({ email: z.string().nullable(), verified: z.boolean() }),
});
export type WidgetSessionResponse = z.infer<typeof widgetSessionResponseSchema>;

/**
 * - `visitor`: the end customer;
 * - `agent`: a reply from the support team (human, or an AI draft a person approved);
 * - `ai`: an answer the AI assistant sent automatically (render with the AI chip and label);
 * - `system`: a fixed line written by code, never by a model (render as a centred event line).
 */
export const WIDGET_MESSAGE_AUTHORS = ['visitor', 'agent', 'ai', 'system'] as const;
export const widgetMessageAuthorSchema = z.enum(WIDGET_MESSAGE_AUTHORS);
export type WidgetMessageAuthor = z.infer<typeof widgetMessageAuthorSchema>;

/**
 * What a `system` line announces (for the live-region announcer and focus handling):
 * `intro` (AI disclosure above the first answer), `handover`, `resolved`, `takeover` (a teammate
 * joined), `notice` (other fixed copy).
 */
export const WIDGET_SYSTEM_KINDS = ['intro', 'handover', 'resolved', 'takeover', 'notice'] as const;
export const widgetSystemKindSchema = z.enum(WIDGET_SYSTEM_KINDS);
export type WidgetSystemKind = z.infer<typeof widgetSystemKindSchema>;

/** A help article an AI answer is based on; open it with getWidgetArticle. */
export const widgetCitationSchema = aiChatCitationSchema;
export type WidgetCitation = z.infer<typeof widgetCitationSchema>;

/**
 * A file on a public message of the visitor's conversation (ADR-0023): the fields of the
 * dashboard's attachment that are safe for the visitor (no hash, no storage note).
 */
export const widgetAttachmentSchema = z.object({
  /**
   * Download id (getWidgetAttachment) when the content is stored; null for a file kept as
   * metadata only (show its name and size, nothing to open).
   */
  id: objectIdSchema.nullable(),
  name: z.string(),
  size: z.number().int().nonnegative(),
  /** The verified type when stored (PNG, JPEG, WebP or PDF); the declared type otherwise. */
  contentType: z.string(),
  /** A stored raster image: show a thumbnail (fetched with the visitor token, blob: URL). */
  previewable: z.boolean(),
});
export type WidgetAttachment = z.infer<typeof widgetAttachmentSchema>;

export const widgetMessageSchema = z.object({
  id: objectIdSchema,
  author: widgetMessageAuthorSchema,
  /**
   * Plain text; render as text (or the widget's safe markdown subset), never as HTML. Empty for
   * a message that is only files (a file sent without a caption).
   */
  text: z.string(),
  /** Files on the message; stored ones can be opened with getWidgetAttachment. */
  attachments: z.array(widgetAttachmentSchema),
  createdAt: isoDateTimeSchema,
  /** `ai` messages only: up to 3 source articles (render as buttons, never raw links). */
  citations: z.array(widgetCitationSchema).max(3).optional(),
  /** Only on the latest AI answer while the conversation is in `ai` mode: show the feedback row. */
  askFeedback: z.boolean().optional(),
  /** `system` messages only. */
  kind: widgetSystemKindSchema.optional(),
});
export type WidgetMessage = z.infer<typeof widgetMessageSchema>;

export const widgetConversationResponseSchema = z.object({
  conversation: widgetConversationSchema.nullable(),
  messages: z.array(widgetMessageSchema),
});
export type WidgetConversationResponse = z.infer<typeof widgetConversationResponseSchema>;

export const widgetMessagesQuerySchema = z.object({ after: objectIdSchema.optional() });
export const widgetMessagesResponseSchema = z.object({ messages: z.array(widgetMessageSchema) });

export const sendWidgetMessageRequestSchema = z.object({
  text: z
    .string()
    .transform((v) => v.normalize('NFC').trim())
    .pipe(z.string().min(1, 'must not be empty').max(WIDGET_MESSAGE_MAX_CHARS)),
});
/** Text sent with a widget attachment (optional caption, multipart field `text`). */
export const sendWidgetAttachmentFieldsSchema = z.object({
  text: z
    .string()
    .transform((v) => v.normalize('NFC').trim())
    .pipe(z.string().max(WIDGET_ATTACHMENT_CAPTION_MAX_CHARS))
    .optional(),
});
export const sendWidgetMessageResponseSchema = z.object({
  conversation: widgetConversationSchema,
  message: widgetMessageSchema,
});

/** A file of a public message in the visitor's own conversation. */
export const widgetAttachmentParamsSchema = z.object({
  messageId: objectIdSchema,
  attachmentId: objectIdSchema,
});
/** `inline`: a raster image for a thumbnail or the viewer (anything else is an attachment). */
export const widgetAttachmentQuerySchema = attachmentDownloadQuerySchema;

export const widgetSuggestQuerySchema = z.object({
  q: z.string().trim().min(3).max(300),
});
export const widgetArticleSuggestionSchema = z.object({
  documentId: z.string(),
  title: z.string(),
  snippet: z.string(),
  anchor: z.string().nullable(),
});
export const widgetSuggestResponseSchema = z.object({
  suggestions: z.array(widgetArticleSuggestionSchema),
});
export type WidgetArticleSuggestion = z.infer<typeof widgetArticleSuggestionSchema>;

export const widgetArticleParamsSchema = z.object({
  documentId: z.string().regex(/^[a-f0-9]{24}$/, 'must be a document id'),
});
export const widgetArticleSchema = z.object({
  documentId: z.string(),
  title: z.string(),
  /** Sanitised markdown (Phase 4); render with the widget's safe subset, never as HTML. */
  body: z.string(),
  updatedAt: isoDateTimeSchema,
});

/**
 * Frames on the visitor's stream (`GET /widget/stream`): `ready`, `message` (a new message in the
 * visitor's conversation: fetch `/widget/messages?after=`), `typing` (an agent or the AI assistant
 * is typing) and `conversation` (status or mode change). Heartbeat comments every 25 s.
 */
export const widgetStreamMessageSchema = z.object({
  id: objectIdSchema,
  author: widgetMessageAuthorSchema,
  createdAt: isoDateTimeSchema,
});
/** `ai`: the AI assistant is working on an answer (show `{assistantName} is typing...`). */
export const widgetStreamTypingSchema = z.object({ author: z.enum(['agent', 'ai']) });
/** Status or mode change (`mode` flips to `human` on handover or takeover). */
export const widgetStreamConversationSchema = z.object({
  status: ticketStatusSchema,
  mode: widgetConversationModeSchema,
});

// ------------------------------------------------------------------ AI answers (visitor actions)

/** "Did this answer your question?" on the latest AI answer. */
export const widgetFeedbackRequestSchema = z.object({
  messageId: objectIdSchema,
  helpful: z.boolean(),
});
export type WidgetFeedbackRequest = z.infer<typeof widgetFeedbackRequestSchema>;

/** "Talk to a person": no body (an empty JSON object is accepted). */
export const widgetHandoverRequestSchema = z.object({}).strict();

/** Optional email an anonymous visitor leaves after handover (stored unverified, never mailed in P1). */
export const widgetFollowUpEmailRequestSchema = z.object({ email: emailSchema });
export type WidgetFollowUpEmailRequest = z.infer<typeof widgetFollowUpEmailRequestSchema>;

export const widgetActionResponseSchema = z.object({ conversation: widgetConversationSchema });
export type WidgetActionResponse = z.infer<typeof widgetActionResponseSchema>;

// ------------------------------------------------------------------ contracts

function contract<const C extends ApiContract>(c: C): C {
  return c;
}

const V1 = '/api/v1';
const WS = `${V1}/workspaces/:workspaceId`;
const wsParams = workspaceParamsSchema;

export const WIDGET_CONTRACTS = {
  getWidgetSettings: contract({
    operationId: 'getWidgetSettings',
    method: 'get',
    path: `${WS}/widget`,
    summary: 'Widget settings: key, allowed origins, theme, greeting and identity verification.',
    tag: 'widget',
    auth: 'bearer',
    permission: 'channels.manage',
    params: wsParams,
    responses: { 200: widgetSettingsSchema },
  }),
  updateWidgetSettings: contract({
    operationId: 'updateWidgetSettings',
    method: 'patch',
    path: `${WS}/widget`,
    summary:
      'Update widget settings. Enabling the widget the first time creates its publishable key; `required` identity mode needs a secret first. Changing `aiAnswers.enabled` also needs `ai.configure` (403); enabling while unavailable is 422 AI_ANSWERS_UNAVAILABLE.',
    tag: 'widget',
    auth: 'bearer',
    permission: 'channels.manage',
    params: wsParams,
    body: updateWidgetSettingsRequestSchema,
    responses: { 200: widgetSettingsSchema },
    errors: [403, 409, 422],
  }),
  rotateWidgetKey: contract({
    operationId: 'rotateWidgetKey',
    method: 'post',
    path: `${WS}/widget/key/rotate`,
    summary:
      'Replace the publishable key. The old key stops working and every visitor session it started ends (within the 10 s settings cache).',
    tag: 'widget',
    auth: 'bearer',
    permission: 'channels.manage',
    params: wsParams,
    responses: { 200: widgetSettingsSchema },
  }),
  rotateWidgetIdentitySecret: contract({
    operationId: 'rotateWidgetIdentitySecret',
    method: 'post',
    path: `${WS}/widget/identity-secret/rotate`,
    summary:
      'Create or replace the identity-verification secret. Returned once; signatures made with the old secret stop verifying.',
    tag: 'widget',
    auth: 'bearer',
    permission: 'channels.manage',
    params: wsParams,
    responses: { 200: widgetIdentitySecretResponseSchema },
    errors: [503],
  }),
  deleteWidgetIdentitySecret: contract({
    operationId: 'deleteWidgetIdentitySecret',
    method: 'delete',
    path: `${WS}/widget/identity-secret`,
    summary: 'Remove the identity-verification secret (identity mode returns to `off`).',
    tag: 'widget',
    auth: 'bearer',
    permission: 'channels.manage',
    params: wsParams,
    responses: { 200: widgetSettingsSchema },
  }),
  sendTicketTyping: contract({
    operationId: 'sendTicketTyping',
    method: 'post',
    path: `${WS}/tickets/:ticketId/typing`,
    summary:
      'Tell the widget visitor of a widget ticket that an agent is typing (at most one signal per 3 s per ticket and member; other channels are ignored).',
    tag: 'widget',
    auth: 'bearer',
    permission: 'messages.reply',
    params: widgetTicketTypingParamsSchema,
    responses: { 202: acceptedResponseSchema },
  }),
  widgetConfig: contract({
    operationId: 'widgetConfig',
    method: 'get',
    path: `${V1}/widget/config`,
    summary:
      'Public widget configuration for a publishable key. Only from an allowed origin (CORS per workspace).',
    tag: 'widget',
    auth: 'widgetKey',
    query: widgetKeyQuerySchema,
    responses: { 200: widgetPublicConfigSchema },
    errors: [403, 404],
  }),
  createWidgetSession: contract({
    operationId: 'createWidgetSession',
    method: 'post',
    path: `${V1}/widget/sessions`,
    summary:
      'Start an anonymous (or identity-verified) visitor session; returns a signed visitor token valid for 1 h.',
    tag: 'widget',
    auth: 'widgetKey',
    body: createWidgetSessionRequestSchema,
    responses: { 201: widgetSessionResponseSchema },
    errors: [401, 403, 404],
  }),
  refreshWidgetSession: contract({
    operationId: 'refreshWidgetSession',
    method: 'post',
    path: `${V1}/widget/sessions/refresh`,
    summary:
      'Rotate the visitor token (the presented one stops working). Accepted up to 24 h after expiry.',
    tag: 'widget',
    auth: 'widgetVisitor',
    responses: { 200: widgetSessionResponseSchema },
    errors: [403],
  }),
  getWidgetConversation: contract({
    operationId: 'getWidgetConversation',
    method: 'get',
    path: `${V1}/widget/conversation`,
    summary:
      "The visitor's conversation and its public messages (never internal notes), newest 200.",
    tag: 'widget',
    auth: 'widgetVisitor',
    responses: { 200: widgetConversationResponseSchema },
    errors: [403],
  }),
  listWidgetMessages: contract({
    operationId: 'listWidgetMessages',
    method: 'get',
    path: `${V1}/widget/messages`,
    summary: "Public messages of the visitor's conversation after a message id (catch-up).",
    tag: 'widget',
    auth: 'widgetVisitor',
    query: widgetMessagesQuerySchema,
    responses: { 200: widgetMessagesResponseSchema },
    errors: [403],
  }),
  sendWidgetMessage: contract({
    operationId: 'sendWidgetMessage',
    method: 'post',
    path: `${V1}/widget/messages`,
    summary:
      'Send a visitor message. The first one opens the conversation (a ticket on the widget channel).',
    tag: 'widget',
    auth: 'widgetVisitor',
    body: sendWidgetMessageRequestSchema,
    responses: { 201: sendWidgetMessageResponseSchema },
    errors: [403, 409],
  }),
  sendWidgetAttachment: contract({
    operationId: 'sendWidgetAttachment',
    method: 'post',
    path: `${V1}/widget/attachments`,
    summary:
      'Send one file as a visitor message (multipart/form-data, field `file`, optional caption `text`). PNG, JPEG, WebP or PDF up to 2 MB, verified by its bytes (415 / 413 with a reason otherwise); charged to the workspace storage quota (413). Rate limited per visitor and workspace; not available in the live demo. Opens the conversation when it is the first message.',
    tag: 'widget',
    auth: 'widgetVisitor',
    body: sendWidgetAttachmentFieldsSchema,
    upload: { field: 'file', maxBytes: ATTACHMENT_LIMITS.maxBytes },
    responses: { 201: sendWidgetMessageResponseSchema },
    errors: [403, 409, 413, 415],
  }),
  getWidgetAttachment: contract({
    operationId: 'getWidgetAttachment',
    method: 'get',
    path: `${V1}/widget/messages/:messageId/attachments/:attachmentId`,
    summary:
      "A stored file of a public message in the visitor's own conversation (ADR-0023): never an internal note, another conversation or a file kept as metadata only (404). Sent with `nosniff`, a sandboxing CSP and `Cache-Control: private, no-store`; `disposition=inline` is honoured for raster images only, everything else is an attachment. Rate limited per visitor (429).",
    tag: 'widget',
    auth: 'widgetVisitor',
    params: widgetAttachmentParamsSchema,
    query: widgetAttachmentQuerySchema,
    responses: { 200: null },
    stream: 'application/octet-stream',
    errors: [403, 404, 429],
  }),
  sendWidgetTyping: contract({
    operationId: 'sendWidgetTyping',
    method: 'post',
    path: `${V1}/widget/typing`,
    summary: 'Tell the agents the visitor is typing (throttled; ignored before a conversation).',
    tag: 'widget',
    auth: 'widgetVisitor',
    responses: { 202: acceptedResponseSchema },
    errors: [403],
  }),
  widgetStream: contract({
    operationId: 'widgetStream',
    method: 'get',
    path: `${V1}/widget/stream`,
    summary:
      "Live updates for the visitor's conversation (fetch-based SSE with the visitor token; no replay, catch up with listWidgetMessages).",
    tag: 'widget',
    auth: 'widgetVisitor',
    responses: { 200: null },
    stream: 'text/event-stream',
    errors: [403, 503],
  }),
  suggestWidgetArticles: contract({
    operationId: 'suggestWidgetArticles',
    method: 'get',
    path: `${V1}/widget/kb/suggest`,
    summary: 'Public, published knowledge base articles matching what the visitor typed.',
    tag: 'widget',
    auth: 'widgetVisitor',
    query: widgetSuggestQuerySchema,
    responses: { 200: widgetSuggestResponseSchema },
    errors: [403],
  }),
  widgetFeedback: contract({
    operationId: 'widgetFeedback',
    method: 'post',
    path: `${V1}/widget/feedback`,
    summary:
      'Visitor feedback on the latest AI answer: `helpful` resolves the conversation (resolved by AI, confirmed), otherwise it goes to the support team. Repeating the same choice is a no-op; any other case is 409 FEEDBACK_NOT_ALLOWED.',
    tag: 'widget',
    auth: 'widgetVisitor',
    body: widgetFeedbackRequestSchema,
    responses: { 200: widgetActionResponseSchema },
    errors: [403, 404, 409, 429],
  }),
  widgetHandover: contract({
    operationId: 'widgetHandover',
    method: 'post',
    path: `${V1}/widget/handover`,
    summary:
      'The visitor asks for a person: the AI stops and the support team gets the conversation with context (idempotent once handed over; 5 per visitor per minute).',
    tag: 'widget',
    auth: 'widgetVisitor',
    body: widgetHandoverRequestSchema,
    responses: { 200: widgetActionResponseSchema },
    errors: [403, 404, 409, 429],
  }),
  widgetFollowUpEmail: contract({
    operationId: 'widgetFollowUpEmail',
    method: 'post',
    path: `${V1}/widget/follow-up-email`,
    summary:
      'An anonymous visitor leaves an email for follow-up after an AI handover (stored unverified and shown to the agent; nothing is mailed automatically; at most 3 changes per conversation).',
    tag: 'widget',
    auth: 'widgetVisitor',
    body: widgetFollowUpEmailRequestSchema,
    responses: { 200: widgetActionResponseSchema },
    errors: [403, 404, 409, 429],
  }),
  getWidgetArticle: contract({
    operationId: 'getWidgetArticle',
    method: 'get',
    path: `${V1}/widget/kb/articles/:documentId`,
    summary: 'One public, published article (sanitised markdown).',
    tag: 'widget',
    auth: 'widgetVisitor',
    params: widgetArticleParamsSchema,
    responses: { 200: widgetArticleSchema },
    errors: [403, 404],
  }),
} as const satisfies Record<string, ApiContract>;
