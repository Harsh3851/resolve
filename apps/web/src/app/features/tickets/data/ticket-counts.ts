import { Injectable, inject, signal } from '@angular/core';
import { type TicketCountsResponse } from '@resolve/shared';
import { type Subscription, filter, firstValueFrom } from 'rxjs';
import { TicketApi } from './ticket-api';
import { WorkspaceEvents } from './workspace-events';

/**
 * Refresh this long after a change: the API (and the browser, `max-age=5`) cache counts for
 * 5 s, so an earlier refetch would return the same numbers. Bursts of events share one refetch.
 */
const EVENT_DEBOUNCE_MS = 6_000;
const POLL_MS = 60_000;

/**
 * Inbox badge counts (`/ticket-counts`) for the active workspace: loaded once, refreshed
 * after ticket events from the shared stream (debounced) and every minute as a fallback.
 */
@Injectable({ providedIn: 'root' })
export class TicketCounts {
  private readonly api = inject(TicketApi);
  private readonly live = inject(WorkspaceEvents);
  private readonly _counts = signal<TicketCountsResponse | null>(null);
  readonly counts = this._counts.asReadonly();

  private workspaceId: string | null = null;
  private sub: Subscription | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  private debounce: ReturnType<typeof setTimeout> | null = null;

  start(workspaceId: string | null): void {
    if (workspaceId === this.workspaceId) return;
    this.stop();
    this.workspaceId = workspaceId;
    this._counts.set(null);
    if (!workspaceId) return;
    void this.refresh();
    this.sub = this.live
      .events(workspaceId)
      .pipe(filter((e) => e.kind === 'reset' || e.type.startsWith('ticket.')))
      .subscribe(() => {
        this.schedule();
      });
    this.poll = setInterval(() => void this.refresh(), POLL_MS);
  }

  stop(): void {
    this.sub?.unsubscribe();
    this.sub = null;
    if (this.poll) clearInterval(this.poll);
    if (this.debounce) clearTimeout(this.debounce);
    this.poll = null;
    this.debounce = null;
    this.workspaceId = null;
  }

  /** After a local change (bulk, merge): refresh soon. */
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
