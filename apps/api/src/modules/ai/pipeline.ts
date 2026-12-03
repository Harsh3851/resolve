import type { KbCitation } from '@resolve/shared';
import type { Logger } from 'pino';
import type { WorkspaceId } from '../../infra/tenancy/context.js';
import {
  JUDGE_PROMPT_VERSION,
  judgeOutputSchema,
  judgeSystemPrompt,
  judgeUserPrompt,
  MAX_JUDGE_PAIRS,
  verdictsByIndex,
  type EntailmentPair,
  type EntailmentVerdict,
} from './entailment.js';
import type { AiGateway, GatewaySettings } from './gateway.js';
import { scanPassage } from './policy.js';
import type { DraftSource } from './prompts/draft.js';
import type { AiRepository } from './repository.js';
import type { AiSlice } from './settings-repository.js';

/*
 * Retrieval and the entailment judge, shared by cited drafts and AI-first widget chat
 * (ADR-0019), so both run one implementation of passage scanning, verified-policy marking and
 * judging.
 */

/** The KB as the AI layer needs it (adapted from the Phase 4 module in the composition root). */
export interface KbPort {
  retrieveForTicket(
    ws: WorkspaceId,
    ticket: { subject: string; text: string },
  ): Promise<{ citations: KbCitation[]; noConfidentMatch: boolean; degraded?: boolean }>;
  /** Full passage text of retrieved chunks and their ingest-time scan verdict. */
  passages(
    ws: WorkspaceId,
    chunkIds: readonly string[],
  ): Promise<Map<string, { text: string; suspicious: boolean }>>;
  /** A KB article's current version and provenance (null when it does not exist). */
  document(
    ws: WorkspaceId,
    documentId: string,
  ): Promise<{ version: number; title: string; uploaded: boolean } | null>;
}

export type RetrievedSource = DraftSource & { citation: KbCitation; verified: boolean };

export interface RetrievalResult {
  sources: RetrievedSource[];
  /** No confident match: nothing to ground an answer on. */
  weak: boolean;
  /** Passages dropped because they looked like injection attempts. */
  suspicious: number;
  /** Vector search was unavailable (lexical hits only). */
  degraded: boolean;
  /** Cosine similarity of the best offered passage (null without vector search). */
  topSimilarity: number | null;
}

/**
 * Public KB passages for a question: the top `maxSources` results, minus passages flagged at
 * ingest or by the scan now (review H1), each cut to `sourceChars`, marked verified only at the
 * article version an admin verified. Retrieval failure yields no sources (never a guess).
 */
export async function retrieveSources(
  deps: { kb: KbPort; repo: AiRepository; logger: Logger },
  ws: WorkspaceId,
  question: { subject: string; text: string },
  limits: { maxSources: number; sourceChars: number },
): Promise<RetrievalResult> {
  try {
    const r = await deps.kb.retrieveForTicket(ws, question);
    const top = r.citations.slice(0, limits.maxSources);
    const passages = await deps.kb.passages(
      ws,
      top.map((c) => c.chunkId),
    );
    let suspicious = 0;
    const safe = top.filter((c) => {
      const p = passages.get(c.chunkId);
      const flagged = p?.suspicious === true || scanPassage(p?.text ?? c.snippet).suspicious;
      if (flagged) suspicious++;
      return !flagged;
    });
    const verified = await deps.repo.verifiedVersions(ws, [
      ...new Set(safe.map((c) => c.documentId)),
    ]);
    const sources = safe.map((c, i) => ({
      n: i + 1,
      heading: [c.title, ...c.headingPath.filter((h) => h !== c.title)].join(' > '),
      text: (passages.get(c.chunkId)?.text ?? c.snippet).slice(0, limits.sourceChars),
      citation: c,
      verified: verified.get(c.documentId) === c.docVersion,
    }));
    const similarities = sources
      .map((s) => s.citation.similarity)
      .filter((v): v is number => typeof v === 'number');
    return {
      sources,
      weak: r.noConfidentMatch || sources.length === 0,
      suspicious,
      degraded: r.degraded === true,
      topSimilarity: similarities.length > 0 ? Math.max(...similarities) : null,
    };
  } catch (err) {
    deps.logger.warn({ err, workspaceId: ws }, 'kb retrieval failed');
    return { sources: [], weak: true, suspicious: 0, degraded: true, topSimilarity: null };
  }
}

export type JudgeResult =
  | { ok: true; verdicts: Map<number, EntailmentVerdict> }
  | { ok: false; reason: 'disabled' | 'quota_exceeded' | 'unavailable' | 'invalid_output' };

/**
 * The entailment judge over (redacted sentence, passage) pairs: one gateway call (quota, cache,
 * call log), at most MAX_JUDGE_PAIRS pairs. An empty batch is trivially ok.
 */
export async function judgePairs(
  deps: { gateway: AiGateway; logger: Logger },
  req: {
    workspaceId: WorkspaceId;
    ticketId: string | null;
    pairs: readonly EntailmentPair[];
    settings: GatewaySettings;
    redactionApplied: boolean;
    slice?: AiSlice;
    requestId?: string | null;
    /** Per-request time budget (chat: the turn's remaining time). */
    budgetMs?: number;
  },
): Promise<JudgeResult> {
  if (req.pairs.length === 0) return { ok: true, verdicts: new Map() };
  const batch = req.pairs.slice(0, MAX_JUDGE_PAIRS);
  const result = await deps.gateway.run({
    workspaceId: req.workspaceId,
    purpose: 'verify',
    ticketId: req.ticketId,
    promptVersion: JUDGE_PROMPT_VERSION,
    system: judgeSystemPrompt(),
    user: judgeUserPrompt(batch),
    schema: judgeOutputSchema,
    maxTokens: 300,
    temperature: 0,
    settings: req.settings,
    redaction: { applied: req.redactionApplied, counts: {} },
    ...(req.slice ? { slice: req.slice } : {}),
    requestId: req.requestId ?? null,
    ...(req.budgetMs !== undefined ? { budgetMs: req.budgetMs } : {}),
  });
  if (!result.ok) {
    deps.logger.info(
      { workspaceId: req.workspaceId, reason: result.reason },
      'entailment judge unavailable',
    );
    return { ok: false, reason: result.reason };
  }
  return { ok: true, verdicts: verdictsByIndex(result.data, batch) };
}
