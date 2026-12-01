import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import { type SlaKind, type Ticket } from '@resolve/shared';
import { type SlaState } from '../../../ui/badge/ticket-states';

/** At risk when this share of the window or less is left (or 15 minutes, whichever is more). */
const AT_RISK_SHARE = 0.25;
const AT_RISK_MIN_MS = 15 * 60_000;

export interface SlaTimer {
  readonly kind: SlaKind;
  readonly label: string;
  readonly state: SlaState;
  readonly dueAt: string | null;
  /** Human text: "2h 5m left", "overdue 4m", "met", "breached 09:42". */
  readonly text: string;
}

/** "45s", "12m", "2h 5m", "3d 4h". */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

function timer(
  kind: SlaKind,
  due: string | null,
  breachedAt: string | null,
  metAt: string | null,
  startedAt: string,
  now: number,
): SlaTimer | null {
  const label = kind === 'first_response' ? 'First response' : 'Resolution';
  if (breachedAt) return { kind, label, state: 'breached', dueAt: due, text: 'breached' };
  if (!due) return null;
  if (metAt) return { kind, label, state: 'met', dueAt: due, text: 'met' };
  const dueMs = Date.parse(due);
  const left = dueMs - now;
  if (left <= 0) {
    // Past due but the server has not recorded the breach yet (its timer job is due).
    return { kind, label, state: 'breached', dueAt: due, text: `overdue ${formatDuration(-left)}` };
  }
  const window = Math.max(0, dueMs - Date.parse(startedAt));
  const atRisk = left <= Math.max(AT_RISK_MIN_MS, window * AT_RISK_SHARE);
  return {
    kind,
    label,
    state: atRisk ? 'at_risk' : 'on_track',
    dueAt: due,
    text: `${formatDuration(left)} left`,
  };
}

/** Both SLA timers of a ticket (those that apply), for the detail panel. */
export function slaTimers(ticket: Ticket, now: number): readonly SlaTimer[] {
  const { sla } = ticket;
  // AI-first chats start their SLA at the handover, not at creation (ADR-0019).
  const startedAt = ticket.slaStartedAt ?? ticket.createdAt;
  return [
    timer(
      'first_response',
      sla.firstResponseDueAt,
      sla.firstResponseBreachedAt,
      ticket.firstResponseAt,
      startedAt,
      now,
    ),
    timer(
      'resolution',
      sla.resolutionDueAt,
      sla.resolutionBreachedAt,
      ticket.resolvedAt ?? ticket.closedAt,
      startedAt,
      now,
    ),
  ].filter((t): t is SlaTimer => t !== null);
}

/**
 * One badge for list rows: a recorded breach wins, then the running timer that is due next;
 * null when no SLA applies (no policy for the priority, or every target met).
 */
export function slaSummary(ticket: Ticket, now: number): SlaTimer | null {
  const timers = slaTimers(ticket, now);
  const breached = timers.find((t) => t.state === 'breached');
  if (breached) return breached;
  if (ticket.status === 'closed') return null;
  const running = timers
    .filter((t) => t.state === 'on_track' || t.state === 'at_risk')
    .sort((a, b) => Date.parse(a.dueAt ?? '') - Date.parse(b.dueAt ?? ''));
  return running[0] ?? null;
}

/**
 * Wall clock for countdowns, ticking every 15 s (often enough for minute precision, cheap
 * for long lists). Pauses while the tab is hidden and catches up when it is shown.
 */
@Injectable({ providedIn: 'root' })
export class SlaClock {
  private readonly _now = signal(Date.now());
  readonly now = this._now.asReadonly();

  constructor() {
    const tick = (): void => {
      this._now.set(Date.now());
    };
    const id = setInterval(tick, 15_000);
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    inject(DestroyRef).onDestroy(() => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    });
  }
}
