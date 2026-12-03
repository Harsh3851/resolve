import * as z from 'zod';
import type { JobSpec } from '../../infra/jobs/queue.js';
import type { OutboxTx } from '../../infra/mongo/outbox.js';
import { AI_CHAT_IDLE_RESOLVE_MINUTES } from '@resolve/shared';
import type {
  AiAnswerEvent,
  AiChatMessageEvent,
  CustomerMessageEvent,
} from '../tickets/service.js';

/*
 * AI job types (ADR-0009, interactive class). Triage is enqueued inside the transaction that
 * stores a customer message, so it exists exactly when the message does; the handler returns at
 * once when AI is off for the workspace (no provider call). Drafts follow a successful triage.
 * Approved tool actions run as their own job, keyed by the action id.
 */

export const AI_TRIAGE_JOB = 'ai.triage';
export const AI_DRAFT_JOB = 'ai.draft';
export const AI_ACTION_JOB = 'ai.action.execute';

/** Automatic retries after "all providers unavailable" (5, 10, 20 min). */
export const AI_RETRY_LIMIT = 3;
export const aiRetryDelayMs = (attempt: number): number => 5 * 60_000 * 2 ** (attempt - 1);

/** Counter the job is charged to; widget-originated work never uses the main quota. */
const sliceSchema = z.enum(['main', 'widget']).default('main');

export const triagePayloadSchema = z.object({
  ticketId: z.string().regex(/^[a-f0-9]{24}$/),
  messageId: z
    .string()
    .regex(/^[a-f0-9]{24}$/)
    .nullable()
    .default(null),
  /** Started by a customer message (a draft may follow), not by a person. */
  auto: z.boolean().default(true),
  attempt: z.number().int().min(1).default(1),
  slice: sliceSchema,
});
export type TriagePayload = z.infer<typeof triagePayloadSchema>;

export const draftPayloadSchema = z.object({
  ticketId: z.string().regex(/^[a-f0-9]{24}$/),
  auto: z.boolean().default(true),
  bypassCache: z.boolean().default(false),
  attempt: z.number().int().min(1).default(1),
  slice: sliceSchema,
});
export type DraftPayload = z.infer<typeof draftPayloadSchema>;

export const actionPayloadSchema = z.object({ actionId: z.string().regex(/^[a-f0-9]{24}$/) });

export function triageJob(
  workspaceId: string,
  payload: TriagePayload,
  key: string,
  runAt?: Date,
): JobSpec {
  return {
    type: AI_TRIAGE_JOB,
    workspaceId,
    payload,
    idempotencyKey: key,
    maxAttempts: 3,
    ...(runAt ? { runAt } : {}),
  };
}

export function draftJob(
  workspaceId: string,
  payload: DraftPayload,
  key: string,
  runAt?: Date,
): JobSpec {
  return {
    type: AI_DRAFT_JOB,
    workspaceId,
    payload,
    idempotencyKey: key,
    maxAttempts: 3,
    ...(runAt ? { runAt } : {}),
  };
}

/**
 * The tickets module's `onCustomerMessage` hook: enqueues triage in the same transaction as the
 * message. Pure (no state), so the composition root can wire it before the AI module exists.
 */
export function enqueueTriageOnMessage(tx: OutboxTx, e: CustomerMessageEvent): void {
  tx.enqueue(
    triageJob(
      e.workspaceId,
      {
        ticketId: e.ticketId,
        messageId: e.messageId,
        auto: true,
        attempt: 1,
        // Anonymous widget traffic is charged to its own slice (never the main quota).
        slice: e.source === 'widget' ? 'widget' : 'main',
      },
      `ai.triage:${e.messageId}`,
    ),
  );
}

// ------------------------------------------------------------------ AI-first widget chat (ADR-0019)

/** Answer (or hand over) one visitor message. No retries: a late answer is worse than a handover. */
export const AI_CHAT_JOB = 'ai.chat.answer';
/** Hands over when no decision exists for a visitor message after the watchdog delay. */
export const AI_CHAT_WATCHDOG_JOB = 'ai.chat.watchdog';
/** Assumed resolution: no visitor reply, feedback or handover for the idle window after an answer. */
export const AI_CHAT_IDLE_JOB = 'ai.chat.idle';

export const AI_CHAT_WATCHDOG_MS = 20_000;

const objectIdString = z.string().regex(/^[a-f0-9]{24}$/);

export const chatPayloadSchema = z.object({
  ticketId: objectIdString,
  messageId: objectIdString,
});
export type ChatPayload = z.infer<typeof chatPayloadSchema>;

export const chatIdlePayloadSchema = z.object({
  ticketId: objectIdString,
  answerMessageId: objectIdString,
});
export type ChatIdlePayload = z.infer<typeof chatIdlePayloadSchema>;

/** The answer job and its watchdog, enqueued with the visitor message (same transaction). */
export function chatJobs(workspaceId: string, p: ChatPayload, now: Date): JobSpec[] {
  return [
    {
      type: AI_CHAT_JOB,
      workspaceId,
      payload: p,
      idempotencyKey: `ai.chat:${p.messageId}`,
      maxAttempts: 1,
    },
    {
      type: AI_CHAT_WATCHDOG_JOB,
      workspaceId,
      payload: p,
      idempotencyKey: `ai.chat.wd:${p.messageId}`,
      maxAttempts: 3,
      runAt: new Date(now.getTime() + AI_CHAT_WATCHDOG_MS),
    },
  ];
}

/** Assumed-resolution check after an AI answer (enqueued with the answer). */
export function chatIdleJob(workspaceId: string, p: ChatIdlePayload, runAt: Date): JobSpec {
  return {
    type: AI_CHAT_IDLE_JOB,
    workspaceId,
    payload: p,
    idempotencyKey: `ai.chat.idle:${p.answerMessageId}`,
    maxAttempts: 3,
    runAt,
  };
}

/** The tickets module's `onAiChatMessage` hook: answer job + watchdog in the message's transaction. */
export function enqueueChatOnMessage(tx: OutboxTx, e: AiChatMessageEvent): void {
  for (const job of chatJobs(
    e.workspaceId,
    { ticketId: e.ticketId, messageId: e.messageId },
    e.at,
  )) {
    tx.enqueue(job);
  }
}

/** The tickets module's `onAiAnswer` hook: the assumed-resolution check after the idle window. */
export function enqueueIdleOnAnswer(tx: OutboxTx, e: AiAnswerEvent): void {
  tx.enqueue(
    chatIdleJob(
      e.workspaceId,
      { ticketId: e.ticketId, answerMessageId: e.answerMessageId },
      new Date(e.at.getTime() + AI_CHAT_IDLE_RESOLVE_MINUTES * 60_000),
    ),
  );
}
