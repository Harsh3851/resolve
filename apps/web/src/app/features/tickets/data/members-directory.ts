import { Injectable, computed, inject, signal } from '@angular/core';
import { type Member } from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { WorkspaceApi } from '../../../core/identity/workspace-api';

/** Roles that can work tickets (the API refuses to assign anyone else). */
const ASSIGNABLE = new Set(['owner', 'admin', 'agent']);

/**
 * Members of the active workspace, for assignee names and pickers. Loaded once per
 * workspace and shared by the inbox and ticket pages; a failed load leaves ids unnamed
 * (shown as "Former member") rather than breaking the page.
 */
@Injectable({ providedIn: 'root' })
export class MembersDirectory {
  private readonly api = inject(WorkspaceApi);
  private readonly _members = signal<readonly Member[]>([]);
  private loadedFor: string | null = null;
  private inflight: Promise<void> | null = null;

  readonly members = this._members.asReadonly();
  readonly assignable = computed(() => this._members().filter((m) => ASSIGNABLE.has(m.role)));
  private readonly byId = computed(() => new Map(this._members().map((m) => [m.userId, m])));

  load(workspaceId: string): Promise<void> {
    if (this.loadedFor === workspaceId) return this.inflight ?? Promise.resolve();
    this.loadedFor = workspaceId;
    this._members.set([]);
    this.inflight = firstValueFrom(this.api.members(workspaceId))
      .then(({ members }) => {
        if (this.loadedFor === workspaceId) this._members.set(members);
      })
      .catch(() => {
        // Retry on the next page load.
        if (this.loadedFor === workspaceId) this.loadedFor = null;
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  /** A member renamed themselves (realtime `member.updated`, or the signed-in user's own edit). */
  rename(userId: string, displayName: string): void {
    this._members.update((list) =>
      list.some((m) => m.userId === userId && m.displayName !== displayName)
        ? list.map((m) => (m.userId === userId ? { ...m, displayName } : m))
        : list,
    );
  }

  /** The member's display name, or null when the id is not a current member. */
  find(userId: string | null): string | null {
    return userId ? (this.byId().get(userId)?.displayName ?? null) : null;
  }

  name(userId: string | null): string | null {
    if (!userId) return null;
    return this.byId().get(userId)?.displayName ?? 'Former member';
  }
}
