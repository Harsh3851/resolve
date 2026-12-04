import { Injectable, inject, signal } from '@angular/core';
import { type TicketCountsResponse } from '@resolve/shared';
import { type Subscription, firstValueFrom } from 'rxjs';
import { type LiveEvent, WorkspaceEvents } from '../../../core/realtime/workspace-events';
import { TicketApi } from './ticket-api';

/**
 * Refresh this long after a change: the API (and the browser, `max-age=5`) cache counts for
 * 5 s, so an earlier refetch would return the same numbers. Bursts of events share one refetch.
 */
const EVENT_DEBOUNCE_MS = 6_000;
const POLL_MS = 60_000;

/** Events that can change a count. */
const COUNTED = new Set<string>([
  'ticket.created',
  'ticket.updated',
  'ticket.deleted',
  'ticket.restored',
  'ticket.merged',
  'ai.chat.handover',
]);

const changesCounts = (e: LiveEvent): boolean => e.kind === 'reset' || COUNTED.has(e.type);

/**
 * Inbox badge counts (`/ticket-counts`) for the active workspace: loaded once, refreshed every
 * minute, and soon after ticket events on the tab's shared stream (the hub, ADR-0024) or a
 * local change (`schedule()`). It never opens a stream of its own.
 */
@Injectable({ providedIn: 'root' })
export class TicketCounts {
  private readonly api = inject(TicketApi);
  private readonly hub = inject(WorkspaceEvents);
  private events: Subscription | null = null;
  private readonly _counts = signal<TicketCountsResponse | null>(null);
  readonly counts = this._counts.asReadonly();

  private workspaceId: string | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  private debounce: ReturnType<typeof setTimeout> | null = null;

  start(workspaceId: string | null): void {
    if (workspaceId === this.workspaceId) return;
    // Keep a refresh asked for before this start: the inbox can load its views (and ask for a
    // refetch) before the shell starts this service, and the first refresh below may still be
    // answered from the browser's 5 s cache with counts from before the reload.
    const pending = this.debounce !== null;
    this.stop();
    this.workspaceId = workspaceId;
    this._counts.set(null);
    if (!workspaceId) return;
    void this.refresh();
    this.poll = setInterval(() => void this.refresh(), POLL_MS);
    this.events = this.hub.events(workspaceId).subscribe((e) => {
      if (changesCounts(e)) this.schedule();
    });
    if (pending) this.schedule();
  }

  stop(): void {
    this.events?.unsubscribe();
    this.events = null;
    if (this.poll) clearInterval(this.poll);
    if (this.debounce) clearTimeout(this.debounce);
    this.poll = null;
    this.debounce = null;
    this.workspaceId = null;
  }

  /** After a ticket event or a local change: refresh once the API cache has expired. */
  schedule(): void {
    if (this.debounce) return;
    this.debounce = setTimeout(() => {
      this.debounce = null;
      void this.refresh();
    }, EVENT_DEBOUNCE_MS);
  }

  private async refresh(): Promise<void> {
    const ws = this.workspaceId;
    if (!ws) return;
    try {
      const counts = await firstValueFrom(this.api.counts(ws));
      if (ws === this.workspaceId) this._counts.set(counts);
    } catch {
      // Badges are optional: keep the last known counts.
    }
  }
}
