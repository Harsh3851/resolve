import mongoose, { type ClientSession, type Connection, type UpdateQuery } from 'mongoose';
import type {
  AiChatState,
  TicketAiFilter,
  TicketDeleteReason,
  TicketListQuery,
  TicketStatus,
} from '@resolve/shared';
import {
  AI_CHAT_SWEEP_FILTER,
  isMongoDuplicate,
  ticketingModels,
  type CustomerDoc,
  type InboundReceiptDoc,
  type MessageDoc,
  type TicketDoc,
  type TicketingModels,
} from '../../infra/mongo/models/ticketing.js';
import { allocateSequence } from '../../infra/mongo/outbox.js';
import { op } from '../../infra/mongo/trusted.js';
import { maskOptional, maskOptionalHtml, maskPaymentCards } from '../../infra/privacy/card-mask.js';

/*
 * Tenant-bound access to tickets, messages, customers and inbound receipts (ADR-0007). A
 * repository is created for one workspace and every method adds `workspaceId` itself; the
 * Mongoose tenancy plugin re-checks it against the request's scope. Writes take the outbox
 * session so they commit atomically with their events and jobs.
 */

type ObjectId = mongoose.Types.ObjectId;
export const toObjectId = (id: string): ObjectId => new mongoose.Types.ObjectId(id);

const opts = (session?: ClientSession) => (session ? { session } : {});

const SORT_FIELD = {
  lastMessageAt: 'lastMessageAt',
  createdAt: 'createdAt',
  slaDueAt: 'slaDueAt',
  number: 'number',
} as const;

type CursorValue = number;

export function encodeCursor(value: CursorValue, id: string): string {
  return Buffer.from(JSON.stringify([value, id]), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): { value: CursorValue; id: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'number' &&
      Number.isFinite(parsed[0]) &&
      typeof parsed[1] === 'string' &&
      /^[a-f0-9]{24}$/.test(parsed[1])
    ) {
      return { value: parsed[0], id: parsed[1] };
    }
  } catch {
    // fall through
  }
  return null;
}

const AI_FILTER_STATE: Readonly<Record<TicketAiFilter, AiChatState | null>> = {
  active: 'ai_active',
  handed_over: 'handed_over',
  resolved: 'ai_resolved',
  none: null,
};

/** `ai` filter values as `aiChat.state` values (null matches tickets without AI chat state). */
export const aiStates = (values: readonly TicketAiFilter[]): (AiChatState | null)[] => [
  ...new Set(values.map((v) => AI_FILTER_STATE[v])),
];

/**
 * "AI handovers" means "needs a person": a handed-over chat leaves that view once a teammate has
 * it: taken over (`agent_takeover`), answered (a human first response) or assigned.
 */
const PERSON_HAS_IT = () => [
  { 'aiChat.handover.reason': 'agent_takeover' },
  { firstResponseAt: op({ $ne: null }) },
  { assigneeId: op({ $ne: null }) },
];
/** List filter: drops handed-over chats a person already has (other `ai` values unaffected). */
const NOT_PERSON_HANDLED = () => ({
  $nor: op([{ 'aiChat.state': 'handed_over', $or: PERSON_HAS_IT() }]),
});

/** Default inbox scope: everything except conversations the AI is still answering. */
const NOT_AI_ACTIVE = () => ({ 'aiChat.state': op({ $ne: 'ai_active' }) });

export interface ListFilters extends TicketListQuery {
  /** Resolved value of `assignee=me`. */
  meUserId?: string;
}

/** How far back a customer's mail is searched for quoted Message-IDs (ADR-0020 "Threading"). */
export const QUOTED_ID_LOOKBACK_MS = 180 * 86_400_000;

/** At most this many ids go into a References header. */
const REFERENCES_MAX = 20;

/**
 * Filter of the quoted-id lookup (findTicketQuotedBy). Only authenticated mail counts: an
 * unauthenticated mail is stored under the address it claims, so a spoofed From must never
 * become evidence of which conversation that customer's mail belongs to. The index
 * `{ workspaceId, authorId, createdAt }` serves it: one customer's messages since `since`.
 */
export function inboundQuotingFilter(
  workspaceId: string,
  customerId: string,
  ids: readonly string[],
  since: Date,
) {
  const quoted = op({ $in: [...ids] });
  return {
    workspaceId,
    authorId: customerId,
    createdAt: op({ $gte: since }),
    direction: 'in' as const,
    'email.senderVerified': true,
    $or: [{ 'email.references': quoted }, { 'email.inReplyTo': quoted }],
  };
}

/**
 * The ids of a References header from the conversation's ids in order, where `stored` are the
 * Message-IDs of its own messages. Past the limit the newest stored ids are kept first (the
 * conversation itself), then the newest quoted ones fill what is left; the order is unchanged.
 */
export function referencesWindow(
  ordered: readonly string[],
  stored: ReadonlySet<string>,
  max = REFERENCES_MAX,
): string[] {
  if (ordered.length <= max) return [...ordered];
  const keep = new Set(ordered.filter((id) => stored.has(id)).slice(-max));
  for (let i = ordered.length - 1; i >= 0 && keep.size < max; i--) {
    const id = ordered[i];
    if (id !== undefined) keep.add(id);
  }
  return ordered.filter((id) => keep.has(id));
}

export function ticketsRepository(connection: Connection, workspaceId: string) {
  const m: TicketingModels = ticketingModels(connection);
  const ws = { workspaceId };
  /**
   * Every normal ticket read and write matches only tickets that are not in the trash (missing
   * field or null), so a deleted ticket leaves lists, search, counts, threading and jobs at once.
   * The trash methods below are the only ones that see deleted tickets.
   */
  const live = { ...ws, deletedAt: null };
  const trashed = { ...ws, deletedAt: op({ $type: 'date' }) };

  /** The list filters (without cursor and sort) as a tenant-scoped Mongo filter. */
  const matchFilter = (
    f: Omit<ListFilters, 'cursor' | 'sort' | 'order' | 'limit'>,
  ): Record<string, unknown> => {
    const filter: Record<string, unknown> = { ...live };
    if (f.status) filter['status'] = op({ $in: f.status });
    if (f.priority) filter['priority'] = op({ $in: f.priority });
    if (f.assignee === 'none') filter['assigneeId'] = null;
    else if (f.assignee === 'me') filter['assigneeId'] = f.meUserId ?? '';
    else if (f.assignee) filter['assigneeId'] = f.assignee;
    if (f.tag) filter['tags'] = f.tag;
    if (f.channel) filter['channel'] = f.channel;
    if (f.customerEmail) filter['customer.email'] = f.customerEmail;
    if (f.breached) filter['slaBreached'] = f.breached === 'true';
    // AI-first widget chats (ADR-0019): without an `ai` filter, conversations the AI is still
    // answering are hidden (not actionable). `none` matches tickets without AI chat state.
    filter['aiChat.state'] = f.ai ? op({ $in: aiStates(f.ai) }) : op({ $ne: 'ai_active' });
    // "AI handovers" means "needs a person" (a chat a teammate has is theirs, not a handover).
    if (f.ai?.includes('handed_over')) Object.assign(filter, NOT_PERSON_HANDLED());
    if (f.q) {
      const number = /^#?(\d{1,9})$/.exec(f.q)?.[1];
      if (number) filter['number'] = Number(number);
      else filter['$text'] = op({ $search: f.q });
    }
    return filter;
  };

  return {
    workspaceId,

    nextTicketNumber(session?: ClientSession): Promise<number> {
      return allocateSequence(connection, 'tickets', 1, session);
    },

    async insertTicket(
      doc: Omit<TicketDoc, '_id' | 'workspaceId'> & { _id?: ObjectId },
      session?: ClientSession,
    ): Promise<TicketDoc> {
      // Card numbers never reach storage, the subject included (card-mask.ts).
      const subject = maskPaymentCards(doc.subject).text;
      const [created] = await m.tickets.create([{ ...doc, subject, ...ws }], opts(session));
      if (!created) throw new Error('ticket insert returned nothing');
      return created.toObject();
    },

    findTicket(id: string | ObjectId, session?: ClientSession): Promise<TicketDoc | null> {
      return m.tickets
        .findOne({ ...live, _id: typeof id === 'string' ? toObjectId(id) : id })
        .session(session ?? null)
        .lean<TicketDoc>()
        .exec();
    },

    findTickets(ids: readonly ObjectId[], session?: ClientSession): Promise<TicketDoc[]> {
      return m.tickets
        .find({ ...live, _id: op({ $in: [...ids] }) })
        .session(session ?? null)
        .lean<TicketDoc[]>()
        .exec();
    },

    findTicketByReplyToken(token: string): Promise<TicketDoc | null> {
      return m.tickets
        .findOne({ ...live, replyToken: token })
        .lean<TicketDoc>()
        .exec();
    },

    /**
     * Conditional update: applies only while `cond` still holds (AI chat state changes, so a
     * stale job or a double click can never act twice). Null when it no longer holds, or when
     * the ticket is in the trash (AI jobs never act on a deleted chat).
     */
    updateTicketIf(
      id: ObjectId,
      cond: Record<string, unknown>,
      update: UpdateQuery<TicketDoc>,
      session?: ClientSession,
    ): Promise<TicketDoc | null> {
      return m.tickets
        .findOneAndUpdate({ ...cond, ...live, _id: id }, update, { new: true, ...opts(session) })
        .lean<TicketDoc>()
        .exec();
    },

    updateTicket(
      id: ObjectId,
      update: UpdateQuery<TicketDoc>,
      session?: ClientSession,
    ): Promise<TicketDoc | null> {
      return m.tickets
        .findOneAndUpdate({ ...live, _id: id }, update, { new: true, ...opts(session) })
        .lean<TicketDoc>()
        .exec();
    },

    async list(f: ListFilters, limit: number): Promise<TicketDoc[]> {
      const and: Record<string, unknown>[] = [];
      const filter = matchFilter(f);
      const field = SORT_FIELD[f.sort];
      if (field === 'slaDueAt') and.push({ slaDueAt: op({ $ne: null }) });
      const dir = f.order === 'desc' ? -1 : 1;
      const cmp = dir === -1 ? '$lt' : '$gt';
      const cursor = f.cursor ? decodeCursor(f.cursor) : null;
      if (cursor) {
        const value = field === 'number' ? cursor.value : new Date(cursor.value);
        const id = toObjectId(cursor.id);
        and.push({
          $or: [{ [field]: op({ [cmp]: value }) }, { [field]: value, _id: op({ [cmp]: id }) }],
        });
      }
      if (and.length > 0) filter['$and'] = and;
      return m.tickets
        .find(filter)
        .sort({ [field]: dir, _id: dir })
        .limit(limit)
        .lean<TicketDoc[]>()
        .exec();
    },

    /** Tickets matching list filters (saved-view badge counts). */
    countMatching(f: Omit<ListFilters, 'cursor' | 'sort' | 'order' | 'limit'>): Promise<number> {
      return m.tickets.countDocuments(matchFilter(f)).exec();
    },

    countTickets(f: {
      status: readonly TicketStatus[];
      assigneeId: string | null;
    }): Promise<number> {
      return m.tickets
        .countDocuments({
          ...live,
          status: op({ $in: [...f.status] }),
          assigneeId: f.assigneeId,
          ...NOT_AI_ACTIVE(),
        })
        .exec();
    },

    /**
     * AI-first chats the AI is answering, and open + pending AI handovers no person has yet (not
     * taken over, answered or assigned; inbox chips).
     */
    async countAi(): Promise<{ active: number; handedOver: number }> {
      const [active, handedOver] = await Promise.all([
        // The sweep's predicate (not merged or deleted; open, pending or resolved): a merged,
        // closed or deleted chat is never one the AI is answering, whatever its stored state.
        m.tickets
          .countDocuments({
            ...live,
            'aiChat.state': AI_CHAT_SWEEP_FILTER['aiChat.state'],
            mergedIntoId: op({ ...AI_CHAT_SWEEP_FILTER.mergedIntoId }),
            status: op({ $in: [...AI_CHAT_SWEEP_FILTER.status.$in] }),
          })
          .exec(),
        m.tickets
          .countDocuments({
            ...live,
            'aiChat.state': 'handed_over',
            ...NOT_PERSON_HANDLED(),
            status: op({ $in: ['open', 'pending'] }),
          })
          .exec(),
      ]);
      return { active, handedOver };
    },

    /** Ticket count per status (one index-backed aggregation; AI-active chats excluded). */
    async countByStatus(): Promise<Partial<Record<TicketStatus, number>>> {
      const rows = await m.tickets.aggregate<{ _id: TicketStatus; n: number }>([
        { $match: { ...live, 'aiChat.state': { $ne: 'ai_active' } } },
        { $group: { _id: '$status', n: { $sum: 1 } } },
      ]);
      return Object.fromEntries(rows.map((r) => [r._id, r.n]));
    },

    cursorFor(t: TicketDoc, sort: TicketListQuery['sort']): string {
      const field = SORT_FIELD[sort];
      const raw = t[field];
      const value = raw instanceof Date ? raw.getTime() : typeof raw === 'number' ? raw : 0;
      return encodeCursor(value, String(t._id));
    },

    // ---------------------------------------------------------------- trash

    /** Moves a live ticket to the trash; null when it is unknown or already deleted. */
    softDeleteTicket(
      id: ObjectId,
      patch: { deletedAt: Date; deletedBy: string | null; deleteReason: TicketDeleteReason },
      session?: ClientSession,
    ): Promise<TicketDoc | null> {
      return m.tickets
        .findOneAndUpdate(
          { ...live, _id: id },
          { $set: { ...patch, purgeStartedAt: null } },
          { new: true, ...opts(session) },
        )
        .lean<TicketDoc>()
        .exec();
    },

    /** A ticket in the trash (null when it is live, unknown or already purged). */
    findTrashedTicket(id: ObjectId, session?: ClientSession): Promise<TicketDoc | null> {
      return m.tickets
        .findOne({ ...trashed, _id: id })
        .session(session ?? null)
        .lean<TicketDoc>()
        .exec();
    },

    /**
     * Brings a deleted ticket back if it was deleted after `deletedAfter` (inside the restore
     * window) and no purge has started; null otherwise.
     */
    restoreTicket(
      id: ObjectId,
      deletedAfter: Date,
      now: Date,
      session?: ClientSession,
    ): Promise<TicketDoc | null> {
      return m.tickets
        .findOneAndUpdate(
          {
            ...ws,
            _id: id,
            deletedAt: op({ $type: 'date', $gt: deletedAfter }),
            purgeStartedAt: null,
          },
          { $set: { deletedAt: null, deletedBy: null, deleteReason: null, updatedAt: now } },
          { new: true, ...opts(session) },
        )
        .lean<TicketDoc>()
        .exec();
    },

    /** Deleted tickets still inside the restore window, most recently deleted first. */
    listTrash(
      deletedAfter: Date,
      cursor: { deletedAt: Date; id: ObjectId } | null,
      limit: number,
    ): Promise<TicketDoc[]> {
      return m.tickets
        .find({
          ...ws,
          deletedAt: op({ $type: 'date', $gt: deletedAfter }),
          ...(cursor
            ? {
                $or: op([
                  { deletedAt: op({ $lt: cursor.deletedAt }) },
                  { deletedAt: cursor.deletedAt, _id: op({ $lt: cursor.id }) },
                ]),
              }
            : {}),
        })
        .sort({ deletedAt: -1, _id: -1 })
        .limit(limit)
        .lean<TicketDoc[]>()
        .exec();
    },

    /**
     * Marks a deleted ticket as being purged; null when it is not in the trash or another purge
     * holds it. One caller wins: the claim is taken only when no purge started, or when the last
     * one started more than `leaseMs` ago (it crashed; the purge steps are idempotent).
     */
    claimPurge(id: ObjectId, now: Date, leaseMs: number): Promise<TicketDoc | null> {
      return m.tickets
        .findOneAndUpdate(
          {
            ...trashed,
            _id: id,
            $or: op([
              { purgeStartedAt: null },
              { purgeStartedAt: op({ $lt: new Date(now.getTime() - leaseMs) }) },
            ]),
          },
          { $set: { purgeStartedAt: now } },
          { new: true },
        )
        .lean<TicketDoc>()
        .exec();
    },

    // ---------------------------------------------------------------- messages

    async insertMessage(
      doc: Omit<MessageDoc, '_id' | 'workspaceId'> & { _id?: ObjectId },
      session?: ClientSession,
    ): Promise<MessageDoc> {
      // Every channel (API, mail, widget, replies, notes) stores messages through here: full card
      // numbers and security codes are masked before the write, and the message is flagged.
      const text = maskPaymentCards(doc.text);
      const html = maskOptionalHtml(doc.htmlSanitized);
      const subject = maskOptional(doc.email?.subject);
      // File names are message text too (shown in the thread and the widget).
      const names = doc.attachments.map((a) => maskPaymentCards(a.name));
      const cards =
        text.cards + html.cards + subject.cards + names.reduce((n, x) => n + x.cards, 0);
      const cvv = text.cvv + html.cvv + subject.cvv + names.reduce((n, x) => n + x.cvv, 0);
      const masked = {
        ...doc,
        text: text.text,
        htmlSanitized: html.value,
        attachments: doc.attachments.map((a, i) => ({ ...a, name: names[i]?.text ?? a.name })),
        ...(doc.email ? { email: { ...doc.email, subject: subject.value ?? null } } : {}),
        ...(cards + cvv > 0 ? { redactions: { cards, cvv } } : {}),
      };
      const [created] = await m.messages.create([{ ...masked, ...ws }], opts(session));
      if (!created) throw new Error('message insert returned nothing');
      return created.toObject();
    },

    /** Up to `limit` messages before `before` (createdAt, _id), newest first (thread paging). */
    listMessagesBefore(
      ticketId: ObjectId,
      before: { createdAt: Date; id: ObjectId } | null,
      limit: number,
    ): Promise<MessageDoc[]> {
      return m.messages
        .find({
          ...ws,
          ticketId,
          ...(before
            ? {
                $or: [
                  { createdAt: op({ $lt: before.createdAt }) },
                  { createdAt: before.createdAt, _id: op({ $lt: before.id }) },
                ],
              }
            : {}),
        })
        .sort({ createdAt: -1, _id: -1 })
        .limit(limit)
        .lean<MessageDoc[]>()
        .exec();
    },

    listMessages(ticketId: ObjectId, limit: number): Promise<MessageDoc[]> {
      return m.messages
        .find({ ...ws, ticketId })
        .sort({ createdAt: 1, _id: 1 })
        .limit(limit)
        .lean<MessageDoc[]>()
        .exec();
    },

    /**
     * Customer messages and replies of one ticket (never internal notes), oldest first: the
     * newest `limit`, or the first `limit` after `afterId` (by createdAt, then id). Widget only.
     */
    async listPublicMessages(
      ticketId: ObjectId,
      o: { afterId?: ObjectId; limit: number },
    ): Promise<MessageDoc[]> {
      const base = { ...ws, ticketId, direction: op({ $in: ['in', 'out'] }) };
      if (!o.afterId) {
        const newest = await m.messages
          .find(base)
          .sort({ createdAt: -1, _id: -1 })
          .limit(o.limit)
          .lean<MessageDoc[]>()
          .exec();
        return newest.reverse();
      }
      const anchor = await m.messages
        .findOne({ ...ws, ticketId, _id: o.afterId })
        .lean<MessageDoc>()
        .exec();
      if (!anchor) return [];
      return m.messages
        .find({
          ...base,
          $or: op([
            { createdAt: op({ $gt: anchor.createdAt }) },
            { createdAt: anchor.createdAt, _id: op({ $gt: anchor._id }) },
          ]),
        })
        .sort({ createdAt: 1, _id: 1 })
        .limit(o.limit)
        .lean<MessageDoc[]>()
        .exec();
    },

    /** Takes a deferred widget triage exactly once (concurrent openers: one wins). */
    claimDeferredTriage(ticketId: ObjectId, session?: ClientSession): Promise<TicketDoc | null> {
      return m.tickets
        .findOneAndUpdate(
          { ...live, _id: ticketId, triageDeferred: true },
          { $set: { triageDeferred: false } },
          { new: true, ...opts(session) },
        )
        .lean<TicketDoc>()
        .exec();
    },

    latestCustomerMessage(ticketId: ObjectId, session?: ClientSession): Promise<MessageDoc | null> {
      return m.messages
        .findOne({ ...ws, ticketId, direction: 'in' })
        .sort({ createdAt: -1, _id: -1 })
        .session(session ?? null)
        .lean<MessageDoc>()
        .exec();
    },

    findMessage(
      ticketId: ObjectId,
      messageId: ObjectId,
      session?: ClientSession,
    ): Promise<MessageDoc | null> {
      return m.messages
        .findOne({ ...ws, ticketId, _id: messageId })
        .session(session ?? null)
        .lean<MessageDoc>()
        .exec();
    },

    findMessageById(messageId: ObjectId, session?: ClientSession): Promise<MessageDoc | null> {
      return m.messages
        .findOne({ ...ws, _id: messageId })
        .session(session ?? null)
        .lean<MessageDoc>()
        .exec();
    },

    updateMessage(
      messageId: ObjectId,
      update: UpdateQuery<MessageDoc>,
      session?: ClientSession,
    ): Promise<MessageDoc | null> {
      return m.messages
        .findOneAndUpdate({ ...ws, _id: messageId }, update, { new: true, ...opts(session) })
        .lean<MessageDoc>()
        .exec();
    },

    /** Replies of a ticket held as failed with `lastError` (the ticket was deleted unsent). */
    heldReplies(
      ticketId: ObjectId,
      lastError: string,
      session?: ClientSession,
    ): Promise<MessageDoc[]> {
      return m.messages
        .find({
          ...ws,
          ticketId,
          direction: 'out',
          'delivery.status': 'failed',
          'delivery.lastError': lastError,
        })
        .session(session ?? null)
        .lean<MessageDoc[]>()
        .exec();
    },

    async moveMessages(
      from: readonly ObjectId[],
      to: ObjectId,
      session?: ClientSession,
    ): Promise<number> {
      // Each message remembers the ticket it was first written on (a message moved twice keeps
      // its first origin), so visitor file access can tell merged-in files apart (ADR-0023).
      // One update per source: the tenancy plugin rejects pipeline updates.
      for (const source of from) {
        await m.messages.updateMany(
          { ...ws, ticketId: source, mergedFromTicketId: null },
          { $set: { mergedFromTicketId: source } },
          opts(session),
        );
      }
      const r = await m.messages.updateMany(
        { ...ws, ticketId: op({ $in: [...from] }) },
        { $set: { ticketId: to } },
        opts(session),
      );
      return r.modifiedCount;
    },

    /** The newest message (any direction) whose Message-ID is one of `ids`. */
    findByEmailIds(ids: readonly string[]): Promise<MessageDoc | null> {
      if (ids.length === 0) return Promise.resolve(null);
      return m.messages
        .findOne({ ...ws, 'email.messageId': op({ $in: [...ids] }) })
        .sort({ createdAt: -1 })
        .lean<MessageDoc>()
        .exec();
    },

    /**
     * The live ticket holding the newest authenticated mail from this customer, since `since`,
     * that quoted one of `ids` in its In-Reply-To/References. A transport may replace the
     * Message-ID we mint (the Gmail API does, ADR-0020): the id the customer's mailbox holds for
     * our mail is then known only from what their replies quoted. Only the sender's own,
     * authenticated mail is searched (inboundQuotingFilter), and a ticket in the trash never
     * hides a live one that the same id was quoted in.
     */
    async findTicketQuotedBy(
      customerId: string,
      ids: readonly string[],
      since: Date,
    ): Promise<TicketDoc | null> {
      if (ids.length === 0) return null;
      const rows = await m.messages
        .find(inboundQuotingFilter(workspaceId, customerId, ids, since))
        .select({ ticketId: 1, createdAt: 1, workspaceId: 1 })
        .sort({ createdAt: -1 })
        .lean<Pick<MessageDoc, 'ticketId'>[]>()
        .exec();
      const seen = new Set<string>();
      for (const { ticketId } of rows) {
        if (seen.has(String(ticketId))) continue;
        seen.add(String(ticketId));
        const ticket = await m.tickets
          .findOne({ ...live, _id: ticketId })
          .lean<TicketDoc>()
          .exec();
        if (ticket) return ticket;
      }
      return null;
    },

    /**
     * Message-IDs of the thread, oldest first (for References), and the latest inbound one.
     * Besides the stored ids this includes what the customer's mail quoted: the ids of our own
     * mail as their mailbox holds them, which differ from the stored ones when the transport
     * replaced our Message-ID (ADR-0020). With a transport that keeps it, both are the same ids
     * unless the customer quoted mail from elsewhere; the stored ids win the window then
     * (referencesWindow).
     */
    async threadEmailIds(
      ticketId: ObjectId,
      session?: ClientSession,
    ): Promise<{ references: string[]; lastInbound: string | null }> {
      const rows = await m.messages
        .find({ ...ws, ticketId, 'email.messageId': op({ $type: 'string' }) })
        .select({ email: 1, direction: 1, createdAt: 1, workspaceId: 1 })
        .sort({ createdAt: 1, _id: 1 })
        .session(session ?? null)
        .lean<Pick<MessageDoc, 'email' | 'direction'>[]>()
        .exec();
      const ids = new Set<string>();
      const stored = new Set<string>();
      for (const { email, direction } of rows) {
        if (!email) continue;
        if (direction === 'in') {
          for (const quoted of email.references) ids.add(quoted);
          if (email.inReplyTo) ids.add(email.inReplyTo);
        }
        ids.add(email.messageId);
        stored.add(email.messageId);
      }
      const lastInbound = rows.filter((r) => r.direction === 'in').at(-1)?.email?.messageId ?? null;
      return { references: referencesWindow([...ids], stored), lastInbound };
    },

    /** Inbound messages of a customer since `since`; `verifiedOnly` counts authenticated ones (RM1). */
    countRecentInbound(customerId: string, since: Date, verifiedOnly = false): Promise<number> {
      return m.messages
        .countDocuments({
          ...ws,
          authorId: customerId,
          createdAt: op({ $gte: since }),
          ...(verifiedOnly ? { 'email.senderVerified': true } : {}),
        })
        .exec();
    },

    // ---------------------------------------------------------------- customers

    async upsertCustomer(
      email: string,
      name: string | null,
      now: Date,
      newTicket: boolean,
      session?: ClientSession,
      flags: { inbound?: boolean } = {},
    ): Promise<CustomerDoc> {
      const doc = await m.customers
        .findOneAndUpdate(
          { ...ws, email },
          {
            // workspaceId and email come from the equality filter on insert (the guard forbids
            // setting workspaceId in an update document).
            $setOnInsert: { createdAt: now, firstInboundAt: flags.inbound ? now : null },
            $set: { lastSeenAt: now, updatedAt: now, ...(name ? { name } : {}) },
            $inc: { ticketCount: newTicket ? 1 : 0 },
          },
          { upsert: true, new: true, ...opts(session) },
        )
        .lean<CustomerDoc>()
        .exec();
      // First (authenticated) mail FROM a customer who already existed, e.g. created by an agent
      // or by unverified mail: outbound to customers who never wrote is capped (H2, RH1). A
      // separate update because `$min` keeps a stored null (null sorts before dates).
      if (flags.inbound && !doc.firstInboundAt) {
        await m.customers
          .updateOne(
            { ...ws, email, firstInboundAt: null },
            { $set: { firstInboundAt: now } },
            opts(session),
          )
          .exec();
        return { ...doc, firstInboundAt: now };
      }
      return doc;
    },

    /** Sender reputation inputs since `since` (FC-M1): verified customers and outbound mail. */
    async senderStats(
      since: Date,
      ownDomain: string | null,
    ): Promise<{
      verifiedCustomers: number;
      verifiedDomains: number;
      outbound: number;
      failed: number;
    }> {
      const [verifiedCustomers, domains, outbound, failed] = await Promise.all([
        m.customers.countDocuments({ ...ws, firstInboundAt: op({ $gte: since }) }).exec(),
        // Distinct customer domains (FC-M1: the reputation bonus counts domains, not addresses).
        m.customers
          .aggregate<{ _id: string }>([
            { $match: { ...ws, firstInboundAt: { $gte: since } } },
            { $group: { _id: { $arrayElemAt: [{ $split: ['$email', '@'] }, 1] } } },
            { $limit: 1_000 },
          ])
          .exec(),
        m.messages
          .countDocuments({
            ...ws,
            direction: 'out',
            'email.messageId': op({ $type: 'string' }),
            createdAt: op({ $gte: since }),
          })
          .exec(),
        m.messages
          .countDocuments({
            ...ws,
            direction: 'out',
            'delivery.status': 'failed',
            createdAt: op({ $gte: since }),
          })
          .exec(),
      ]);
      const verifiedDomains = domains.filter((d) => d._id && d._id !== ownDomain).length;
      return { verifiedCustomers, verifiedDomains, outbound, failed };
    },

    findCustomerByEmail(email: string): Promise<CustomerDoc | null> {
      return m.customers
        .findOne({ ...ws, email })
        .lean<CustomerDoc>()
        .exec();
    },

    // ---------------------------------------------------------------- inbound receipts

    /** Receipts since `since` (optionally from one sender domain): flood caps, review M2. */
    countReceiptsSince(since: Date, senderDomain?: string): Promise<number> {
      return m.receipts
        .countDocuments({
          ...ws,
          // A domain's cap counts unverified mail only: a spoofed From cannot fill the cap of the
          // real domain's authenticated senders (re-review RM1).
          ...(senderDomain ? { senderDomain, senderVerified: op({ $ne: true }) } : {}),
          // Mail already held back, and mail of verified known customers (exempt), does not
          // count against the caps.
          outcome: op({ $ne: 'throttled' }),
          exempt: op({ $ne: true }),
          receivedAt: op({ $gte: since }),
        })
        .exec();
    },

    /** Removes the `throttled` receipt of a Message-ID, so an admin release can ingest it (RM1). */
    async dropThrottledReceipt(providerMessageId: string): Promise<boolean> {
      const r = await m.receipts
        .deleteOne({ ...ws, providerMessageId, outcome: 'throttled' })
        .exec();
      return r.deletedCount > 0;
    },

    receiptExists(providerMessageId: string): Promise<boolean> {
      return m.receipts
        .countDocuments({ ...ws, providerMessageId })
        .exec()
        .then((n) => n > 0);
    },

    /** Inserts the idempotency receipt; false when this Message-ID was already received. */
    async insertReceipt(
      doc: Omit<InboundReceiptDoc, '_id' | 'workspaceId'>,
      session?: ClientSession,
    ): Promise<boolean> {
      try {
        await m.receipts.create([{ ...doc, ...ws }], opts(session));
        return true;
      } catch (err) {
        if (isMongoDuplicate(err)) return false;
        throw err;
      }
    },

    /** Mailgun replay cache: false when the token was seen before. */
    async rememberWebhookToken(provider: string, token: string, now: Date): Promise<boolean> {
      try {
        await m.webhookTokens.create([{ ...ws, provider, token, createdAt: now }]);
        return true;
      } catch (err) {
        if (isMongoDuplicate(err)) return false;
        throw err;
      }
    },
  };
}

export type TicketsRepository = ReturnType<typeof ticketsRepository>;
