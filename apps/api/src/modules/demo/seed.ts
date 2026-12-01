import { createHash } from 'node:crypto';
import type { TicketPriority } from '@resolve/shared';
import type { Types } from 'mongoose';
import type { JobSpec } from '../../infra/jobs/queue.js';
import type { AnalyticsDayDoc } from '../../infra/mongo/models/integrations.js';
import type {
  CustomerDoc,
  MessageDoc,
  TicketDoc,
  TicketSlaDoc,
} from '../../infra/mongo/models/ticketing.js';
import { checkGrounding, type DraftSentence } from '../ai/grounding.js';
import { DRAFT_PROMPT_VERSION } from '../ai/prompts/draft.js';
import { SENTIMENT_SCORE, TRIAGE_PROMPT_VERSION } from '../ai/prompts/triage.js';
import type {
  AgentActionDoc,
  AiDraftDoc,
  AiTriageDoc,
  AiVerifiedDocumentDoc,
} from '../ai/repository.js';
import type {
  KbChunkDoc,
  KbCollectionDoc,
  KbDocumentDoc,
  KbStateDoc,
  KbVersionDoc,
} from '../kb/repository.js';
import { chunkDocument, type Chunk } from '../kb/ingest/chunker.js';
import { initialSla, slaJobs, slaSummary, type SlaTargets } from '../tickets/sla-timers.js';
import { DEMO_EMAIL_DOMAIN } from './config.js';
import { historyDays } from './fixtures/analytics.js';
import { DEMO_ARTICLES } from './fixtures/kb.js';
import { DEMO_TICKETS } from './fixtures/tickets.js';
import type { FixtureArticle, FixtureMember, FixtureTicket } from './fixtures/types.js';
import { seededObjectId, seededToken } from './ids.js';
import { renderFixtureMarkdown } from './markdown.js';

/*
 * Builds every document of a demo workspace from the fixtures, as plain data (no I/O). Inputs
 * are the session, the workspace, the member ids, the moment of creation and the cached
 * fixture vectors; the same inputs always give the same documents (deterministic ids, times
 * relative to `now`), which is what makes seeding idempotent and testable.
 *
 * The documents have exactly the shapes the owning modules write (same Mongoose schemas, which
 * reject unknown fields), and their derived values come from the modules' own pure functions:
 * SLA deadlines and breaches (tickets/sla-timers), chunks (kb/ingest/chunker) and the ground
 * check of the AI drafts (ai/grounding), so a seeded draft carries the issues and citations the
 * real pipeline would have produced for the same text.
 */

/** SLA policy of the demo workspace (minutes): also written through the SLA service. */
export const DEMO_SLA: Readonly<Record<TicketPriority, SlaTargets>> = {
  urgent: { firstResponseMins: 30, resolutionMins: 240 },
  high: { firstResponseMins: 60, resolutionMins: 480 },
  normal: { firstResponseMins: 240, resolutionMins: 1_440 },
  low: { firstResponseMins: 480, resolutionMins: 2_880 },
};

/** Model id stored on seeded AI output: it was written by hand, not by a model. */
export const FIXTURE_MODEL = 'demo-fixture';
export const DEMO_INBOX = `support@${DEMO_EMAIL_DOMAIN}`;

const MINUTE = 60_000;

export interface SeedMembers {
  owner: string;
  agent: string;
  visitor: string;
}

export interface SeedInput {
  sessionId: string;
  workspaceId: string;
  now: Date;
  members: SeedMembers;
  embeddingModel: string;
  /** Vector per chunk hash (fixture vector cache). */
  vectors: ReadonlyMap<string, Buffer>;
}

export interface SeedDocs {
  tickets: TicketDoc[];
  messages: MessageDoc[];
  customers: CustomerDoc[];
  triage: AiTriageDoc[];
  drafts: AiDraftDoc[];
  actions: AgentActionDoc[];
  verified: AiVerifiedDocumentDoc[];
  kbCollections: KbCollectionDoc[];
  kbDocuments: KbDocumentDoc[];
  kbVersions: KbVersionDoc[];
  kbChunks: KbChunkDoc[];
  kbState: KbStateDoc[];
  analyticsDays: AnalyticsDayDoc[];
  /** Breach checks for the SLA deadlines still running (enqueued after the insert). */
  slaJobs: JobSpec[];
  /** Highest ticket number (the `<ws>:tickets` counter is raised to it). */
  ticketCount: number;
}

export interface PreparedArticle {
  fixture: FixtureArticle;
  chunks: Chunk[];
  bodyHtml: string;
  contentHash: string;
}

let prepared: PreparedArticle[] | undefined;

/** The fixture articles chunked and rendered (memoised: pure and identical for every demo). */
export function preparedArticles(): PreparedArticle[] {
  prepared ??= DEMO_ARTICLES.map((fixture) => ({
    fixture,
    chunks: chunkDocument({ title: fixture.title, body: fixture.body }),
    bodyHtml: renderFixtureMarkdown(fixture.body),
    contentHash: createHash('sha256')
      .update(fixture.title)
      .update('\n')
      .update(fixture.body)
      .digest('hex'),
  }));
  return prepared;
}

/** Every chunk text to embed (passage embeddings: context line plus text, as the pipeline). */
export function fixtureChunks(): { hash: string; text: string }[] {
  return preparedArticles().flatMap((a) =>
    a.chunks.map((c) => ({ hash: c.hash, text: `${c.context}\n\n${c.text}` })),
  );
}

const ago = (now: Date, minutes: number) => new Date(now.getTime() - minutes * MINUTE);

function contentWords(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/\p{L}{4,}/gu) ?? []).map((w) => w.replace(/s$/, '')));
}

/** The chunk of an article that shares most words with the sentence (its citation). */
function bestChunk(article: PreparedArticle, sentence: string): Chunk {
  const words = contentWords(sentence);
  let best = article.chunks[0];
  let bestScore = -1;
  for (const c of article.chunks) {
    const have = contentWords(c.text);
    const score = [...words].filter((w) => have.has(w)).length;
    if (score > bestScore) [best, bestScore] = [c, score];
  }
  if (!best) throw new Error(`demo article ${article.fixture.key} has no chunks`);
  return best;
}

function buildKb(input: SeedInput) {
  const { sessionId, workspaceId: ws, now } = input;
  const at = ago(now, 30 * 24 * 60); // the help centre predates the tickets
  const collections = new Map<string, KbCollectionDoc>();
  const documents: KbDocumentDoc[] = [];
  const versions: KbVersionDoc[] = [];
  const chunks: KbChunkDoc[] = [];
  const chunkIds = new Map<string, { id: Types.ObjectId; docId: Types.ObjectId }>();
  for (const a of preparedArticles()) {
    const f = a.fixture;
    let collection = collections.get(f.collectionName);
    if (!collection) {
      collection = {
        _id: seededObjectId(sessionId, 'kb_collection', f.collectionName, at),
        workspaceId: ws,
        name: f.collectionName,
        description: '',
        createdAt: at,
        updatedAt: at,
      };
      collections.set(f.collectionName, collection);
    }
    const docId = seededObjectId(sessionId, 'kb_document', f.key, at);
    documents.push({
      _id: docId,
      workspaceId: ws,
      kind: 'article',
      title: f.title,
      body: f.body,
      bodyHtml: a.bodyHtml,
      sourceType: 'markdown',
      status: 'published',
      visibility: 'public',
      collectionId: collection._id,
      tags: [...f.tags],
      version: 1,
      contentHash: a.contentHash,
      authorId: input.members.owner,
      updatedBy: input.members.owner,
      file: null,
      index: {
        state: 'ready',
        indexedVersion: 1,
        chunkCount: a.chunks.length,
        embeddingModel: input.embeddingModel,
        error: null,
        attempts: 1,
        progress: null,
        requestSeq: 0,
        indexSeq: 1,
        updatedAt: at,
      },
      publishedAt: at,
      createdAt: at,
      updatedAt: at,
    });
    versions.push({
      _id: seededObjectId(sessionId, 'kb_version', f.key, at),
      workspaceId: ws,
      documentId: docId,
      version: 1,
      title: f.title,
      body: f.body,
      contentHash: a.contentHash,
      size: Buffer.byteLength(f.body),
      authorId: input.members.owner,
      createdAt: at,
    });
    for (const c of a.chunks) {
      const embedding = input.vectors.get(c.hash);
      if (!embedding) throw new Error(`no fixture vector for chunk ${c.hash}`);
      const id = seededObjectId(sessionId, 'kb_chunk', `${f.key}:${String(c.ord)}`, at);
      chunkIds.set(c.hash, { id, docId });
      chunks.push({
        _id: id,
        workspaceId: ws,
        documentId: docId,
        docVersion: 1,
        ord: c.ord,
        headingPath: c.headingPath,
        anchor: c.anchor,
        context: c.context,
        text: c.text,
        tokenCount: c.tokenCount,
        hash: c.hash,
        suspicious: false,
        embedding,
        embeddingModel: input.embeddingModel,
        dims: embedding.length / 4,
        createdAt: at,
      });
    }
  }
  const state: KbStateDoc = {
    _id: seededObjectId(sessionId, 'kb_state', 'state', at),
    workspaceId: ws,
    generation: 1,
    embedDay: null,
    embedCount: 0,
    updatedAt: at,
  };
  const verified: AiVerifiedDocumentDoc[] = preparedArticles()
    .filter((a) => a.fixture.verifiedPolicy)
    .map((a) => ({
      _id: seededObjectId(sessionId, 'ai_verified', a.fixture.key, at),
      workspaceId: ws,
      documentId: String(seededObjectId(sessionId, 'kb_document', a.fixture.key, at)),
      docVersion: 1,
      title: a.fixture.title,
      uploaded: false,
      verifiedBy: input.members.owner,
      verifiedAt: at,
    }));
  return {
    collections: [...collections.values()],
    documents,
    versions,
    chunks,
    state,
    chunkIds,
    verified,
  };
}

const isActive = (t: FixtureTicket) => t.status === 'open' || t.status === 'pending';

/** Deadlines from the policy; a deadline that passed unmet is recorded as breached at it. */
function slaOf(
  t: FixtureTicket,
  createdAt: Date,
  firstResponseAt: Date | null,
  resolvedAt: Date | null,
  now: Date,
): TicketSlaDoc {
  const sla = initialSla(DEMO_SLA[t.priority], createdAt);
  const frDue = sla.firstResponseDueAt;
  if (frDue) {
    const answeredLate = firstResponseAt !== null && firstResponseAt > frDue;
    const unanswered =
      firstResponseAt === null && (isActive(t) ? now > frDue : (resolvedAt ?? now) > frDue);
    if (answeredLate || unanswered) sla.firstResponseBreachedAt = frDue;
  }
  const resDue = sla.resolutionDueAt;
  if (resDue && (resolvedAt ? resolvedAt > resDue : now > resDue)) {
    sla.resolutionBreachedAt = resDue;
  }
  return sla;
}

export function buildSeed(input: SeedInput): SeedDocs {
  const { sessionId, workspaceId: ws, now } = input;
  const kb = buildKb(input);
  const articles = new Map(preparedArticles().map((a) => [a.fixture.key, a]));
  const member = (m: FixtureMember | 'visitor') => input.members[m];
  const docs: SeedDocs = {
    tickets: [],
    messages: [],
    customers: [],
    triage: [],
    drafts: [],
    actions: [],
    verified: kb.verified,
    kbCollections: kb.collections,
    kbDocuments: kb.documents,
    kbVersions: kb.versions,
    kbChunks: kb.chunks,
    kbState: [kb.state],
    analyticsDays: [],
    slaJobs: [],
    ticketCount: 0,
  };

  const customers = new Map<string, CustomerDoc>();
  // Oldest first: ticket numbers follow arrival order, as in a real desk.
  const ordered = [...DEMO_TICKETS].sort(
    (a, b) => (b.messages[0]?.ago ?? 0) - (a.messages[0]?.ago ?? 0),
  );
  ordered.forEach((t, index) => {
    const first = t.messages[0];
    const last = t.messages.at(-1);
    if (!first || !last) throw new Error(`demo ticket ${t.key} has no messages`);
    const createdAt = ago(now, first.ago);
    const ticketId = seededObjectId(sessionId, 'ticket', t.key, createdAt);
    const email = t.customer.email.toLowerCase();
    let customer = customers.get(email);
    if (!customer) {
      customer = {
        _id: seededObjectId(sessionId, 'customer', email, createdAt),
        workspaceId: ws,
        email,
        name: t.customer.name,
        ticketCount: 0,
        firstInboundAt: createdAt,
        lastSeenAt: createdAt,
        createdAt,
        updatedAt: createdAt,
      };
      customers.set(email, customer);
    }
    customer.ticketCount++;

    const viaEmail = t.channel === 'email';
    const counts = { inbound: 0, outbound: 0, notes: 0 };
    let previousMailId: string | null = null;
    const references: string[] = [];
    let firstResponseAt: Date | null = null;
    let lastCustomerMessage: MessageDoc | null = null;
    t.messages.forEach((m, i) => {
      const at = ago(now, m.ago);
      const author = m.by ?? 'agent';
      const mailId =
        viaEmail && m.from !== 'note'
          ? `${seededToken(sessionId, 'mail', `${t.key}:${String(i)}`)}@${DEMO_EMAIL_DOMAIN}`
          : null;
      const message: MessageDoc = {
        _id: seededObjectId(sessionId, 'message', `${t.key}:${String(i)}`, at),
        workspaceId: ws,
        ticketId,
        direction: m.from === 'customer' ? 'in' : m.from === 'agent' ? 'out' : 'internal',
        authorType: m.from === 'customer' ? 'customer' : 'agent',
        authorId: m.from === 'customer' ? String(customer._id) : member(author),
        text: m.text,
        htmlSanitized: null,
        email: mailId
          ? {
              messageId: mailId,
              inReplyTo: previousMailId,
              references: [...references],
              from: m.from === 'customer' ? email : null,
              to: m.from === 'customer' ? [DEMO_INBOX] : [email],
              cc: [],
              subject: m.from === 'customer' && i === 0 ? t.subject : `Re: ${t.subject}`,
              senderVerified: m.from === 'customer' ? true : null,
            }
          : null,
        attachments: [],
        attachmentsOmitted: 0,
        // Past replies are history from before the demo: shown as delivered, never sent.
        delivery:
          m.from === 'agent' ? { status: 'sent', attempts: 1, lastError: null, sentAt: at } : null,
        createdAt: at,
      };
      if (mailId) {
        previousMailId = mailId;
        references.push(mailId);
      }
      if (m.from === 'customer') {
        counts.inbound++;
        lastCustomerMessage = message;
        if (at > customer.lastSeenAt) customer.lastSeenAt = at;
      } else if (m.from === 'agent') {
        counts.outbound++;
        firstResponseAt ??= at;
      } else {
        counts.notes++;
      }
      docs.messages.push(message);
    });

    const resolvedAt =
      t.status === 'resolved' || t.status === 'closed' ? ago(now, t.resolvedAgo ?? last.ago) : null;
    const sla = slaOf(t, createdAt, firstResponseAt, resolvedAt, now);
    const state = { sla, status: t.status, firstResponseAt, createdAt };
    const summary = slaSummary(state);
    const triage = t.ai?.triage;
    docs.tickets.push({
      _id: ticketId,
      workspaceId: ws,
      number: index + 1,
      subject: t.subject,
      status: t.status,
      priority: t.priority,
      category: t.category,
      sentiment: t.sentiment,
      aiStatus: triage ? 'triaged' : null,
      channel: t.channel,
      channelId: null,
      customer: { id: customer._id, email, name: t.customer.name },
      assigneeId: t.assignee ? member(t.assignee) : null,
      tags: [...t.tags],
      sla,
      slaDueAt: summary.slaDueAt,
      slaBreached: summary.slaBreached,
      firstResponseAt,
      resolvedAt,
      closedAt: t.status === 'closed' ? resolvedAt : null,
      lastMessageAt: ago(now, last.ago),
      counts,
      mergedIntoId: null,
      replyToken: seededToken(sessionId, 'reply', t.key),
      unverifiedSender: false,
      possibleDuplicateOfId: null,
      triageDeferred: false,
      csat:
        t.csat && resolvedAt
          ? {
              score: t.csat.score,
              comment: t.csat.comment,
              at: new Date(Math.min(now.getTime(), resolvedAt.getTime() + 45 * MINUTE)),
            }
          : null,
      csatRequest: null,
      createdAt,
      updatedAt: ago(now, last.ago),
    });
    docs.slaJobs.push(...slaJobs(ws, String(ticketId), state));

    if (triage) {
      const triagedAt = new Date(createdAt.getTime() + MINUTE);
      const score = SENTIMENT_SCORE[triage.sentiment];
      const applied = {
        category: triage.confidence.category >= 0.6 && t.category === triage.category,
        priority: triage.confidence.priority >= 0.6 && t.priority === triage.priority,
        sentiment: triage.confidence.sentiment >= 0.5 && t.sentiment === score,
      };
      docs.triage.push({
        _id: seededObjectId(sessionId, 'ai_triage', t.key, triagedAt),
        workspaceId: ws,
        ticketId,
        category: triage.category,
        priority: triage.priority,
        sentiment: triage.sentiment,
        language: triage.language,
        summary: triage.summary,
        confidence: { ...triage.confidence },
        applied,
        abstained: [],
        appliedValues: {
          category: applied.category ? triage.category : null,
          priority: applied.priority ? triage.priority : null,
          sentiment: applied.sentiment ? score : null,
        },
        provider: 'groq',
        model: FIXTURE_MODEL,
        promptVersion: TRIAGE_PROMPT_VERSION,
        injectionSuspected: false,
        overrides: [],
        runs: 1,
        createdAt: triagedAt,
        updatedAt: triagedAt,
      });
    }

    const draft = t.ai?.draft;
    const source = lastCustomerMessage as MessageDoc | null;
    let draftId: Types.ObjectId | null = null;
    if (draft && source) {
      const draftedAt = new Date(source.createdAt.getTime() + MINUTE);
      const numbers = new Map<string, number>();
      const offered: { n: number; chunk: Chunk; article: PreparedArticle }[] = [];
      const sentences: DraftSentence[] = draft.sentences.map((s) => ({
        text: s.text,
        sources: s.sources.map((key) => {
          const article = articles.get(key);
          if (!article) throw new Error(`demo draft cites unknown article ${key}`);
          const chunk = bestChunk(article, s.text);
          let n = numbers.get(chunk.hash);
          if (n === undefined) {
            n = offered.length + 1;
            numbers.set(chunk.hash, n);
            offered.push({ n, chunk, article });
          }
          return n;
        }),
      }));
      const verifiedSources = new Set(
        offered.filter((o) => o.article.fixture.verifiedPolicy).map((o) => o.n),
      );
      const customerText = [
        t.subject,
        ...t.messages.filter((m) => m.from === 'customer').map((m) => m.text),
      ].join('\n');
      const grounding = checkGrounding(
        sentences,
        offered.map((o) => ({ n: o.n, text: o.chunk.text })),
        customerText,
        { linkDomains: [], verifiedSources },
      );
      draftId = seededObjectId(sessionId, 'ai_draft', t.key, draftedAt);
      docs.drafts.push({
        _id: draftId,
        workspaceId: ws,
        ticketId,
        sourceMessageId: source._id,
        status: 'proposed',
        body: grounding.body,
        noConfidentAnswer: false,
        flags: grounding.flags,
        issues: grounding.issues,
        needsReview: grounding.issues.length > 0,
        acknowledgedIssues: null,
        citations: offered.map((o) => {
          const ids = kb.chunkIds.get(o.chunk.hash);
          if (!ids) throw new Error('demo draft cites a chunk that was not seeded');
          return {
            n: o.n,
            chunkId: String(ids.id),
            documentId: String(ids.docId),
            title: o.article.fixture.title,
            anchor: o.chunk.anchor,
            snippet: o.chunk.text.slice(0, 240),
            text: o.chunk.text,
            similarity: 0.82,
            verified: o.article.fixture.verifiedPolicy === true,
          };
        }),
        entailment: [],
        confidence: draft.confidence,
        grounding: {
          factualSentences: grounding.factualSentences,
          citedSentences: grounding.citedSentences,
          removedSentences: grounding.removedSentences,
          citationMarkers: grounding.citationMarkers,
          validMarkers: grounding.validMarkers,
        },
        provider: 'groq',
        model: FIXTURE_MODEL,
        promptVersion: DRAFT_PROMPT_VERSION,
        outcome: null,
        finalText: null,
        editDistance: null,
        editRatio: null,
        decidedBy: null,
        decidedAt: null,
        rejectReason: null,
        sentMessageId: null,
        createdAt: draftedAt,
        updatedAt: draftedAt,
      });
    }

    (t.ai?.actions ?? []).forEach((a, i) => {
      const proposedAt = new Date(createdAt.getTime() + 2 * MINUTE);
      const id = seededObjectId(sessionId, 'agent_action', `${t.key}:${String(i)}`, proposedAt);
      docs.actions.push({
        _id: id,
        workspaceId: ws,
        ticketId,
        draftId,
        tool: a.tool,
        args: a.tool === 'tagTicket' ? { tags: [...a.args.tags] } : { ...a.args },
        rationale: a.rationale,
        status: 'proposed',
        requiresConfirmation: false,
        result: null,
        error: null,
        decidedBy: null,
        decidedAt: null,
        rejectReason: null,
        executedAt: null,
        idempotencyKey: `demo:${t.key}:${String(i)}`,
        createdAt: proposedAt,
        updatedAt: proposedAt,
      });
    });
  });

  docs.customers = [...customers.values()];
  docs.ticketCount = ordered.length;
  docs.analyticsDays = historyDays(now).map((d) => ({
    ...d,
    _id: seededObjectId(sessionId, 'analytics_day', d.day, now),
    workspaceId: ws,
    computedAt: now,
  }));
  return docs;
}
