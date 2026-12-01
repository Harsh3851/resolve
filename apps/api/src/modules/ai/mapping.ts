import type { AgentAction, AiCall, AiDraft, AiTriage } from '@resolve/shared';
import type { AgentActionDoc, AiCallDoc, AiDraftDoc, AiTriageDoc } from './repository.js';

/** Documents -> API DTOs (ISO dates, string ids). */

const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

export function toTriage(t: AiTriageDoc): AiTriage {
  return {
    ticketId: String(t.ticketId),
    category: t.category,
    priority: t.priority,
    sentiment: t.sentiment,
    language: t.language,
    summary: t.summary,
    confidence: t.confidence,
    applied: t.applied,
    abstained: t.abstained ?? [],
    provider: t.provider,
    model: t.model,
    promptVersion: t.promptVersion,
    injectionSuspected: t.injectionSuspected,
    overrides: t.overrides.map((o) => ({
      field: o.field,
      aiValue: o.aiValue,
      value: o.value,
      by: o.by,
      source: o.source,
      at: o.at.toISOString(),
    })),
    runs: t.runs,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  };
}

export function toDraft(d: AiDraftDoc): AiDraft {
  return {
    id: String(d._id),
    ticketId: String(d.ticketId),
    status: d.status,
    body: d.body,
    noConfidentAnswer: d.noConfidentAnswer,
    flags: d.flags,
    issues: (d.issues ?? []).map((i) => ({
      index: i.index,
      text: i.text,
      reasons: i.reasons as AiDraft['issues'][number]['reasons'],
    })),
    needsReview: d.needsReview ?? false,
    acknowledgedIssues: d.acknowledgedIssues ?? null,
    citations: d.citations.map((c) => ({
      n: c.n,
      chunkId: c.chunkId,
      documentId: c.documentId,
      title: c.title,
      anchor: c.anchor,
      snippet: c.snippet,
      similarity: c.similarity,
      verified: c.verified ?? false,
    })),
    confidence: d.confidence,
    grounding: {
      factualSentences: d.grounding.factualSentences,
      citedSentences: d.grounding.citedSentences,
      removedSentences: d.grounding.removedSentences,
      citationMarkers: d.grounding.citationMarkers,
      validMarkers: d.grounding.validMarkers,
    },
    provider: d.provider,
    model: d.model,
    promptVersion: d.promptVersion,
    outcome: d.outcome,
    finalText: d.finalText,
    editDistance: d.editDistance,
    editRatio: d.editRatio,
    decidedBy: d.decidedBy,
    decidedAt: iso(d.decidedAt),
    rejectReason: d.rejectReason,
    sentMessageId: d.sentMessageId ? String(d.sentMessageId) : null,
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString(),
  };
}

export function toAction(a: AgentActionDoc): AgentAction {
  return {
    id: String(a._id),
    ticketId: String(a.ticketId),
    draftId: a.draftId ? String(a.draftId) : null,
    tool: a.tool,
    args: a.args,
    rationale: a.rationale,
    status: a.status,
    requiresConfirmation: a.requiresConfirmation,
    result: a.result,
    error: a.error,
    decidedBy: a.decidedBy,
    decidedAt: iso(a.decidedAt),
    rejectReason: a.rejectReason,
    executedAt: iso(a.executedAt),
    createdAt: a.createdAt.toISOString(),
    updatedAt: a.updatedAt.toISOString(),
  };
}

export function toCall(c: AiCallDoc): AiCall {
  return {
    id: String(c._id),
    purpose: c.purpose,
    ticketId: c.ticketId ? String(c.ticketId) : null,
    promptVersion: c.promptVersion,
    provider: c.provider,
    model: c.model,
    outcome: c.outcome,
    attempts: c.attempts.map((a) => ({
      provider: a.provider,
      model: a.model,
      outcome: a.outcome as AiCall['attempts'][number]['outcome'],
      latencyMs: a.latencyMs,
      status: a.status,
    })),
    tokensIn: c.tokensIn,
    tokensOut: c.tokensOut,
    latencyMs: c.latencyMs,
    redaction: { applied: c.redaction.applied, counts: c.redaction.counts },
    citations: c.citations ? { total: c.citations.total, valid: c.citations.valid } : null,
    requestId: c.requestId,
    createdAt: c.createdAt.toISOString(),
    expiresAt: c.expiresAt.toISOString(),
  };
}
