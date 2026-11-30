import { Injectable } from '@angular/core';

interface ReturnPoint {
  /** The inbox URL (path + query) the ticket was opened from. */
  readonly url: string;
  readonly ticketId: string;
  readonly scrollY: number;
}

/**
 * Where the person was in the inbox when they opened a ticket, so Back returns focus to the
 * same row and the same scroll position (Phase 3 web review M5). One entry; used once.
 */
@Injectable({ providedIn: 'root' })
export class InboxReturnState {
  private point: ReturnPoint | null = null;

  remember(url: string, ticketId: string, scrollY: number): void {
    this.point = { url, ticketId, scrollY };
  }

  /** The saved point for this inbox URL, cleared on read. */
  take(url: string): ReturnPoint | null {
    const point = this.point;
    this.point = null;
    return point?.url === url ? point : null;
  }
}
