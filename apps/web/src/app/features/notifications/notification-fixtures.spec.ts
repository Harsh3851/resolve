import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import {
  type MarkNotificationReadResponse,
  type MarkNotificationsReadResponse,
  type Notification,
  type NotificationListResponse,
} from '@resolve/shared';
import { Observable, Subject, isObservable, of, throwError } from 'rxjs';
import { type LiveEvent, type LiveState } from '../../core/realtime/workspace-events';

export const WS = '01JDQZ0000000000000000000W';
export const USER = '01JDQZ00000000000000000U01';

let counter = 0;

/** A feed item; ids grow with `n` so newest-first ordering is predictable. */
export function makeNotification(n: number, over: Partial<Notification> = {}): Notification {
  counter++;
  return {
    id: `6750${n.toString(16).padStart(20, '0')}`,
    type: 'ticket_created',
    ticketId: `6740${(n % 7).toString(16).padStart(20, '0')}`,
    ticketNumber: n,
    subject: `Subject ${String(n)}`,
    snippet: `Snippet ${String(n)}`,
    actorLabel: 'Website visitor',
    slaKind: null,
    handoverReason: null,
    createdAt: new Date(Date.UTC(2026, 11, 3, 10, 0, n)).toISOString(),
    readAt: null,
    ...over,
  };
}

export function created(n: Notification, seq = counter): LiveEvent {
  return {
    kind: 'event',
    type: 'notification.created',
    data: { notification: n },
    actor: { type: 'system', id: null },
    seq,
  };
}

/** Hub stand-in: tests push events and set the connection state. */
export class FakeHub {
  readonly subject = new Subject<LiveEvent>();
  readonly state = signal<LiveState>('live');
  readonly opened: string[] = [];
  events(workspaceId: string): Observable<LiveEvent> {
    this.opened.push(workspaceId);
    return this.subject.asObservable();
  }
  activate(): void {
    // Not used by the centre.
  }
}

/**
 * API stand-in: a queue of list answers (an answer, an error, or an observable the test
 * completes later, for requests in flight) and recorded mark calls.
 */
export class FakeApi {
  lists: (NotificationListResponse | Error | Observable<NotificationListResponse>)[] = [];
  listCalls: { before?: string; limit?: number }[] = [];
  marks: string[] = [];
  failMarks = false;
  /** Marks answer 404 (the item expired, was trimmed or its ticket purged). */
  goneMarks = false;
  unreadAfterMark = 0;

  list(_ws: string, options: { before?: string; limit?: number } = {}) {
    this.listCalls.push(options);
    const next = this.lists.shift() ?? { notifications: [], unreadCount: 0, nextBefore: null };
    if (isObservable(next)) return next;
    return next instanceof Error ? throwError(() => next) : of(next);
  }
  markRead(_ws: string, id: string) {
    this.marks.push(`one:${id}`);
    return this.answer<MarkNotificationReadResponse>({
      notification: makeNotification(1),
      unreadCount: this.unreadAfterMark,
    });
  }
  markAllRead() {
    this.marks.push('all');
    return this.answer<MarkNotificationsReadResponse>({ updated: 1, unreadCount: 0 });
  }
  markTicketRead(_ws: string, ticketId: string) {
    this.marks.push(`ticket:${ticketId}`);
    return this.answer<MarkNotificationsReadResponse>({
      updated: 1,
      unreadCount: this.unreadAfterMark,
    });
  }
  private answer<T>(value: T): Observable<T> {
    if (this.goneMarks) return throwError(() => new HttpErrorResponse({ status: 404 }));
    return this.failMarks ? throwError(() => new Error('offline')) : of(value);
  }
}

export function page(items: Notification[], unreadCount = items.length): NotificationListResponse {
  return { notifications: items, unreadCount, nextBefore: null };
}
