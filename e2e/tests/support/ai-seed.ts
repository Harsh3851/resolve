import { readFileSync } from 'node:fs';
import { ObjectId } from 'mongodb';
import { withTestMongo } from './test-database.js';

/*
 * AI fixtures for web e2e, built from the RECORDED provider outputs in the API's eval cassettes
 * (apps/api/evals/ai/cassettes): no live AI calls. The running API has no replay mode yet, so
 * the recorded triage and draft outputs are written to the private e2e Mongo the way the AI
 * service stores them, and `ai.*` events are emitted the way the outbox does (next seq of the
 * workspace counter + an `events` insert, picked up by the change stream). Everything a person
 * then does (override, approve and send, reject, approve a tool) goes through the real API.
 */

const CASSETTE = new URL(
  '../../../apps/api/evals/ai/cassettes/groq__openai_gpt-oss-20b.json',
  import.meta.url,
);

interface RecordedTriage {
  category: string;
  priority: 'low' | 'normal' | 'high' | 'urgent';
  sentiment: 'negative' | 'neutral' | 'positive';
  language: string;
  summary: string;
  confidence: { category: number; priority: number; sentiment: number; language: number };
  injection?: boolean;
}

interface RecordedDraft {
  sentences: { text: string; sources: number[] }[];
  confidence: number;
}

function recorded(): { triage: RecordedTriage[]; drafts: RecordedDraft[] } {
  const cassette = JSON.parse(readFileSync(CASSETTE, 'utf8')) as Record<string, { text: string }>;
  const triage: RecordedTriage[] = [];
  const drafts: RecordedDraft[] = [];
  for (const entry of Object.values(cassette)) {
    let json: unknown;
    try {
      json = JSON.parse(entry.text);
    } catch {
      continue;
    }
    if (typeof json !== 'object' || json === null) continue;
    if ('category' in json) triage.push(json as RecordedTriage);
    if ('sentences' in json) drafts.push(json as RecordedDraft);
  }
  return { triage, drafts };
}

/** A recorded triage (optionally one the detector flagged as injection). */
export function recordedTriage(injection = false): RecordedTriage {
  const found = recorded().triage.find((t) => Boolean(t.injection) === injection);
  if (!found) throw new Error('no recorded triage in the cassette');
  return found;
}

/** A recorded cited draft with at least two cited sentences. */
export function recordedDraft(): RecordedDraft {
  const found = recorded().drafts.find(
    (d) => d.sentences.filter((s) => s.sources.length).length >= 2,
  );
  if (!found) throw new Error('no recorded draft in the cassette');
  return found;
}

/** Body in the stored form: each sentence followed by its [n] markers. */
export function draftBody(draft: RecordedDraft): string {
  return draft.sentences.map((s) => s.text + s.sources.map((n) => `[${n}]`).join('')).join(' ');
}

export async function emitEvent(
  workspaceId: string,
  type: string,
  data: Record<string, unknown>,
): Promise<void> {
  await withTestMongo(async (db) => {
    const counter = await db
      .collection<{ _id: string; seq: number }>('counters')
      .findOneAndUpdate(
        { _id: `${workspaceId}:events` },
        { $inc: { seq: 1 } },
        { upsert: true, returnDocument: 'after' },
      );
    await db.collection('events').insertOne({
      workspaceId,
      seq: counter?.seq ?? 1,
      type,
      data,
      actor: { type: 'system', id: null },
      createdAt: new Date(),
    });
  });
}

export async function seedTriage(
  workspaceId: string,
  ticketId: string,
  triage: RecordedTriage,
): Promise<void> {
  const now = new Date();
  await withTestMongo(async (db) => {
    await db.collection('ai_triage').insertOne({
      workspaceId,
      ticketId: new ObjectId(ticketId),
      category: triage.category,
      priority: triage.priority,
      sentiment: triage.sentiment,
      language: triage.language,
      summary: triage.summary,
      confidence: triage.confidence,
      applied: { category: true, priority: false, sentiment: true },
      abstained: [],
      appliedValues: { category: triage.category, priority: null, sentiment: null },
      provider: 'groq',
      model: 'openai/gpt-oss-20b',
      promptVersion: 'triage-recorded',
      injectionSuspected: Boolean(triage.injection),
      overrides: [],
      runs: 1,
      createdAt: now,
      updatedAt: now,
    });
    await db
      .collection('tickets')
      .updateOne({ _id: new ObjectId(ticketId) }, { $set: { aiStatus: 'triaged' } });
  });
}

export async function seedDraft(
  workspaceId: string,
  ticketId: string,
  draft: RecordedDraft,
  options: {
    flags?: string[];
    issues?: { index: number; text: string; reasons: string[] }[];
    /** The message the draft answers (the API calls a draft stale when newer ones exist). */
    sourceMessageId?: string;
  } = {},
): Promise<string> {
  const id = new ObjectId();
  const now = new Date();
  const numbers = [...new Set(draft.sentences.flatMap((s) => s.sources))].sort((a, b) => a - b);
  const issues = options.issues ?? [];
  await withTestMongo(async (db) => {
    await db.collection('ai_drafts').insertOne({
      _id: id,
      workspaceId,
      ticketId: new ObjectId(ticketId),
      sourceMessageId: options.sourceMessageId ? new ObjectId(options.sourceMessageId) : null,
      status: 'proposed',
      body: draftBody(draft),
      noConfidentAnswer: false,
      flags: options.flags ?? [],
      issues,
      needsReview: issues.length > 0,
      acknowledgedIssues: null,
      citations: numbers.map((n) => ({
        n,
        chunkId: `e2e-chunk-${n}`,
        documentId: `e2e-doc-${n}`,
        title: `Help article ${n} (e2e fixture)`,
        anchor: null,
        snippet: `Recorded source passage ${n} used by the draft.`,
        similarity: 0.8,
      })),
      confidence: draft.confidence,
      grounding: {
        factualSentences: draft.sentences.length,
        citedSentences: draft.sentences.filter((s) => s.sources.length).length,
        removedSentences: issues.length,
        citationMarkers: numbers.length,
        validMarkers: numbers.length,
      },
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      promptVersion: 'draft-recorded',
      outcome: null,
      finalText: null,
      editDistance: null,
      editRatio: null,
      decidedBy: null,
      decidedAt: null,
      rejectReason: null,
      sentMessageId: null,
      createdAt: now,
      updatedAt: now,
    });
  });
  return id.toHexString();
}

export async function seedAction(
  workspaceId: string,
  ticketId: string,
  action: { tool: string; args: Record<string, unknown>; rationale: string },
  requiresConfirmation = false,
): Promise<string> {
  const id = new ObjectId();
  const now = new Date();
  await withTestMongo(async (db) => {
    await db.collection('agent_actions').insertOne({
      _id: id,
      workspaceId,
      ticketId: new ObjectId(ticketId),
      draftId: null,
      tool: action.tool,
      args: action.args,
      rationale: action.rationale,
      status: 'proposed',
      requiresConfirmation,
      result: null,
      error: null,
      decidedBy: null,
      decidedAt: null,
      rejectReason: null,
      executedAt: null,
      idempotencyKey: `e2e-${id.toHexString()}`,
      createdAt: now,
      updatedAt: now,
    });
  });
  return id.toHexString();
}

/** Marks the ticket's AI as unavailable (providers down), as the AI job does. */
export async function setAiStatus(ticketId: string, aiStatus: string): Promise<void> {
  await withTestMongo(async (db) => {
    await db
      .collection('tickets')
      .updateOne({ _id: new ObjectId(ticketId) }, { $set: { aiStatus } });
  });
}
