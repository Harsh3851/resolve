import { Injectable, inject } from '@angular/core';
import {
  AI_HANDOVER_REASONS,
  AI_HANDOVER_REASON_LABELS,
  type AiHandoverReason,
  type AnalyticsSummary,
  analyticsSummarySchema,
} from '@resolve/shared';
import { ApiClient } from '../../core/api/api-client';
import { endpoint } from '../../core/identity/endpoints';

/*
 * Data for the AI chat analytics card (ADR-0019, spec section 7): honest metrics only. Confirmed
 * and assumed resolutions stay separate, every handover has a reason, and there is deliberately
 * no "deflection" figure. Usable on its own or with a summary the Analytics page already has.
 */

export type AiChatSummary = AnalyticsSummary['aiChat'];

export interface ReasonRow {
  readonly reason: AiHandoverReason;
  readonly label: string;
  readonly count: number;
  /** Share of all handovers, 0..1. */
  readonly share: number;
}

export interface AiChatStats {
  /** Conversations that ended in the range (AI resolutions + handovers); the rate denominator. */
  readonly ended: number;
  readonly started: number;
  readonly answeredTurns: number;
  readonly resolutionConfirmed: number | null;
  readonly resolutionAssumed: number | null;
  readonly handoverRate: number | null;
  readonly helpfulness: number | null;
  readonly feedbackCount: number;
  readonly handovers: number;
  readonly topReasons: readonly ReasonRow[];
  readonly medianAnswerSec: number | null;
}

/** "62%" (whole percent), or "No data yet" when the rate has no denominator. */
export function formatRate(rate: number | null): string {
  return rate === null ? 'No data yet' : `${Math.round(rate * 100)}%`;
}

/** Derived figures for the card; reasons ordered by count (ties in the fixed reason order). */
export function aiChatStats(s: AiChatSummary, top = 3): AiChatStats {
  const handovers = s.handedOver.total;
  const ended = s.resolved.confirmed + s.resolved.assumed + handovers;
  const rows = AI_HANDOVER_REASONS.map((reason) => ({
    reason,
    label: AI_HANDOVER_REASON_LABELS[reason],
    count: s.handedOver.byReason[reason] ?? 0,
    share: handovers > 0 ? (s.handedOver.byReason[reason] ?? 0) / handovers : 0,
  }))
    .filter((r) => r.count > 0)
    .sort((a, b) => b.count - a.count);
  return {
    ended,
    started: s.started,
    answeredTurns: s.answeredTurns,
    resolutionConfirmed: s.resolutionRateConfirmed,
    resolutionAssumed: s.resolutionRateAssumed,
    handoverRate: s.handoverRate,
    helpfulness: s.helpfulness,
    feedbackCount: s.feedback.helpful + s.feedback.notHelpful,
    handovers,
    topReasons: rows.slice(0, top),
    medianAnswerSec: s.answerLatency.medianSec,
  };
}

/** YYYY-MM-DD of `days` local days ending today (inclusive), for the summary range. */
export function lastDays(days: number, now = new Date()): { from: string; to: string } {
  const day = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1));
  return { from: day(from), to: day(now) };
}

@Injectable({ providedIn: 'root' })
export class AiChatAnalyticsApi {
  private readonly api = inject(ApiClient);

  /** `getAnalyticsSummary` (analytics.read); the card reads only its `aiChat` block. */
  summary(workspaceId: string, range: { from: string; to: string }) {
    return this.api.get(endpoint('getAnalyticsSummary', { workspaceId }), analyticsSummarySchema, {
      params: range,
    });
  }
}
