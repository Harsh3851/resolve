import type { SlaKind, TicketStatus } from '@resolve/shared';
import type { JobSpec } from '../../infra/jobs/queue.js';
import type { TicketSlaDoc } from '../../infra/mongo/models/ticketing.js';

/*
 * SLA timers (pure functions). A ticket gets a first-response and a resolution deadline from the
 * policy of its priority. The first-response timer stops at the first agent reply, the resolution
 * timer when the ticket is resolved or closed; reopening starts a new resolution cycle. Breaches
 * are detected by `sla.check` jobs scheduled at each deadline (job queue, ADR-0009); a job whose
 * deadline no longer matches the ticket (priority changed, reply sent) is a no-op.
 */

export interface SlaTargets {
  firstResponseMins: number;
  resolutionMins: number;
}

const MINUTE = 60_000;
const plus = (at: Date, mins: number) => new Date(at.getTime() + mins * MINUTE);

export const EMPTY_SLA: TicketSlaDoc = {
  firstResponseDueAt: null,
  resolutionDueAt: null,
  firstResponseBreachedAt: null,
  resolutionBreachedAt: null,
};

export function initialSla(targets: SlaTargets | null, createdAt: Date): TicketSlaDoc {
  if (!targets) return { ...EMPTY_SLA };
  return {
    firstResponseDueAt: plus(createdAt, targets.firstResponseMins),
    resolutionDueAt: plus(createdAt, targets.resolutionMins),
    firstResponseBreachedAt: null,
    resolutionBreachedAt: null,
  };
}

export interface SlaState {
  sla: TicketSlaDoc;
  status: TicketStatus;
  firstResponseAt: Date | null;
  createdAt: Date;
  /**
   * When the SLA clock started (ADR-0019): the AI handover for AI-first widget chats. `null`
   * means it has not started (the AI still answers: no timers); absent means creation.
   */
  slaStartedAt?: Date | null;
}

const isActive = (status: TicketStatus) => status === 'open' || status === 'pending';

/** Where the SLA clock starts: the handover for AI-first chats, otherwise creation. */
export function slaStart(t: Pick<SlaState, 'createdAt' | 'slaStartedAt'>): Date | null {
  return t.slaStartedAt === undefined ? t.createdAt : t.slaStartedAt;
}

/**
 * Re-targets unbreached, still-running timers after a priority change, measured from the SLA
 * start (`slaStartedAt ?? createdAt`). No timers while the clock has not started (AI answering).
 */
export function retargetSla(t: SlaState, targets: SlaTargets | null): TicketSlaDoc {
  const start = slaStart(t);
  if (!start) return { ...t.sla };
  const next = { ...t.sla };
  if (!t.sla.firstResponseBreachedAt && !t.firstResponseAt) {
    next.firstResponseDueAt = targets ? plus(start, targets.firstResponseMins) : null;
  }
  if (!t.sla.resolutionBreachedAt && isActive(t.status)) {
    next.resolutionDueAt = targets ? plus(start, targets.resolutionMins) : null;
  }
  return next;
}

/** A resolved/closed ticket reopened: a new resolution cycle starts now. */
export function reopenSla(sla: TicketSlaDoc, targets: SlaTargets | null, now: Date): TicketSlaDoc {
  return {
    ...sla,
    resolutionDueAt: targets ? plus(now, targets.resolutionMins) : null,
    resolutionBreachedAt: null,
  };
}

/** Deadlines still running (not met, not breached). */
export function pendingDeadlines(t: SlaState): { kind: SlaKind; dueAt: Date }[] {
  const out: { kind: SlaKind; dueAt: Date }[] = [];
  if (
    t.sla.firstResponseDueAt &&
    !t.firstResponseAt &&
    !t.sla.firstResponseBreachedAt &&
    isActive(t.status)
  ) {
    out.push({ kind: 'first_response', dueAt: t.sla.firstResponseDueAt });
  }
  if (t.sla.resolutionDueAt && !t.sla.resolutionBreachedAt && isActive(t.status)) {
    out.push({ kind: 'resolution', dueAt: t.sla.resolutionDueAt });
  }
  return out;
}

/** Denormalised fields for indexes and filters. */
export function slaSummary(t: SlaState): { slaDueAt: Date | null; slaBreached: boolean } {
  const due = pendingDeadlines(t)
    .map((d) => d.dueAt.getTime())
    .sort((a, b) => a - b)[0];
  return {
    slaDueAt: due === undefined ? null : new Date(due),
    slaBreached: Boolean(t.sla.firstResponseBreachedAt ?? t.sla.resolutionBreachedAt),
  };
}

export const SLA_CHECK_JOB = 'sla.check';

/** Breach-check jobs for every running deadline (idempotent per ticket, kind and deadline). */
export function slaJobs(workspaceId: string, ticketId: string, t: SlaState): JobSpec[] {
  return pendingDeadlines(t).map((d) => ({
    type: SLA_CHECK_JOB,
    workspaceId,
    payload: { ticketId, kind: d.kind, dueAt: d.dueAt.toISOString() },
    runAt: d.dueAt,
    idempotencyKey: `sla:${ticketId}:${d.kind}:${String(d.dueAt.getTime())}`,
    maxAttempts: 10,
  }));
}
