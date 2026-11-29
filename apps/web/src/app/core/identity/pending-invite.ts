import { Injectable } from '@angular/core';

/**
 * Keeps an invite token in memory while the invitee signs in (the token never goes into a URL
 * query, storage or logs). A full reload loses it; the email link still works then.
 */
@Injectable({ providedIn: 'root' })
export class PendingInvite {
  private token: string | null = null;

  hold(token: string): void {
    this.token = token;
  }

  peek(): string | null {
    return this.token;
  }

  clear(): void {
    this.token = null;
  }
}
