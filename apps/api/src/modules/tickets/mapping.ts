import {
  ATTACHMENT_NOTES,
  messagePreview,
  type AiChatSummary,
  type AttachmentNote,
  type Message,
  type MessageSummary,
  type Ticket,
} from '@resolve/shared';
import type { AttachmentDoc, MessageDoc, TicketDoc } from '../../infra/mongo/models/ticketing.js';

/** Stored raster images may be previewed (through a blob: URL, ADR-0022 and ADR-0023). */
const PREVIEWABLE: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/webp']);
/** Whether a file has stored content that is a raster image (a thumbnail can be shown). */
export const isPreviewable = (a: Pick<AttachmentDoc, 'fileId' | 'contentType'>): boolean =>
  Boolean(a.fileId) && PREVIEWABLE.has(a.contentType);
const isAttachmentNote = (v: unknown): v is AttachmentNote =>
  typeof v === 'string' && (ATTACHMENT_NOTES as readonly string[]).includes(v);

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/** Compact AI chat state for the ticket DTO (null: not an AI-first conversation). */
export function toAiChatSummary(t: TicketDoc): AiChatSummary | null {
  const c = t.aiChat;
  if (!c) return null;
  return {
    state: c.state,
    turns: c.turns,
    handoverReason: c.handover?.reason ?? null,
    handoverAt: iso(c.handover?.at),
    resolvedBy: c.state === 'ai_resolved' ? (c.resolution?.by ?? null) : null,
  };
}

export function toTicket(t: TicketDoc): Ticket {
  return {
    id: String(t._id),
    number: t.number,
    subject: t.subject,
    status: t.status,
    priority: t.priority,
    category: t.category,
    sentiment: t.sentiment,
    aiStatus: t.aiStatus,
    channel: t.channel,
    customer: { id: String(t.customer.id), email: t.customer.email, name: t.customer.name },
    assigneeId: t.assigneeId,
    tags: [...t.tags],
    sla: {
      firstResponseDueAt: iso(t.sla.firstResponseDueAt),
      resolutionDueAt: iso(t.sla.resolutionDueAt),
      firstResponseBreachedAt: iso(t.sla.firstResponseBreachedAt),
      resolutionBreachedAt: iso(t.sla.resolutionBreachedAt),
      nextDueAt: iso(t.slaDueAt),
      breached: t.slaBreached,
    },
    slaStartedAt: t.slaStartedAt === undefined ? t.createdAt.toISOString() : iso(t.slaStartedAt),
    aiChat: toAiChatSummary(t),
    firstResponseAt: iso(t.firstResponseAt),
    resolvedAt: iso(t.resolvedAt),
    closedAt: iso(t.closedAt),
    lastMessageAt: t.lastMessageAt.toISOString(),
    counts: {
      inbound: t.counts.inbound,
      outbound: t.counts.outbound,
      notes: t.counts.notes,
      ai: t.counts.ai ?? 0,
    },
    unverifiedSender: t.unverifiedSender,
    possibleDuplicateOfId: t.possibleDuplicateOfId ? String(t.possibleDuplicateOfId) : null,
    mergedIntoId: t.mergedIntoId ? String(t.mergedIntoId) : null,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  };
}

export function toMessage(m: MessageDoc): Message {
  return {
    id: String(m._id),
    ticketId: String(m.ticketId),
    direction: m.direction,
    authorType: m.authorType,
    authorId: m.authorId,
    text: m.text,
    html: m.htmlSanitized,
    email: m.email
      ? {
          messageId: m.email.messageId,
          inReplyTo: m.email.inReplyTo,
          references: [...m.email.references],
          from: m.email.from,
          to: [...m.email.to],
          cc: [...m.email.cc],
          subject: m.email.subject,
          senderVerified: m.email.senderVerified ?? null,
        }
      : null,
    attachments: m.attachments.map((a) => ({
      id: a.fileId ? String(a.fileId) : null,
      name: a.name,
      size: a.size,
      contentType: a.contentType,
      sha256: a.sha256,
      note: isAttachmentNote(a.note) ? a.note : null,
      previewable: isPreviewable(a),
    })),
    attachmentsOmitted: m.attachmentsOmitted,
    delivery: m.delivery
      ? {
          status: m.delivery.status,
          attempts: m.delivery.attempts,
          lastError: m.delivery.lastError,
          sentAt: iso(m.delivery.sentAt),
        }
      : null,
    chat: m.ai
      ? {
          kind: m.ai.kind,
          citations: m.ai.citations.slice(0, 3).map((c) => ({
            documentId: c.documentId,
            title: c.title,
            anchor: c.anchor,
          })),
          ...(m.ai.assistantName ? { assistantName: m.ai.assistantName.slice(0, 40) } : {}),
        }
      : null,
    createdAt: m.createdAt.toISOString(),
  };
}

/** Realtime event payload for a message: no body, just a preview (review H3). */
export function toMessageSummary(m: MessageDoc): MessageSummary {
  return {
    id: String(m._id),
    ticketId: String(m.ticketId),
    direction: m.direction,
    authorType: m.authorType,
    authorId: m.authorId,
    // A message that is only files previews as "📎 1 attachment", never as a blank line.
    preview: messagePreview(m.text, m.attachments.length),
    attachmentCount: m.attachments.length,
    delivery: m.delivery
      ? {
          status: m.delivery.status,
          attempts: m.delivery.attempts,
          lastError: m.delivery.lastError,
          sentAt: m.delivery.sentAt ? m.delivery.sentAt.toISOString() : null,
        }
      : null,
    createdAt: m.createdAt.toISOString(),
  };
}
