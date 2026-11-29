import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { type Member, type Role, canChangeRole, canRemoveMember } from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { type AppError, toAppError } from '../../core/api/app-error';
import { formatDate } from '../../core/format/date';
import { AuthService } from '../../core/identity/auth.service';
import { ROLE_DESCRIPTIONS, ROLE_LABELS, ROLE_ORDER } from '../../core/identity/roles';
import { WorkspaceApi } from '../../core/identity/workspace-api';
import { AvatarComponent } from '../../ui/avatar/avatar.component';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { ButtonDirective, IconButtonDirective } from '../../ui/button/button.directive';
import { ConfirmService } from '../../ui/dialog/confirm.service';
import { EmptyStateComponent } from '../../ui/empty-state/empty-state.component';
import { ErrorStateComponent } from '../../ui/error-state/error-state.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { SkeletonComponent } from '../../ui/skeleton/skeleton.component';
import { ToastService } from '../../ui/toast/toast.service';

interface MemberRow {
  readonly member: Member;
  readonly isSelf: boolean;
  /** Roles the caller may move this member to (current role included), per the RBAC rules. */
  readonly roleOptions: readonly Role[];
  readonly canRemove: boolean;
  /** Why the controls are unavailable, for the hint next to the role. */
  readonly lockedReason: string | null;
}

@Component({
  selector: 'rs-members-page',
  imports: [
    RouterLink,
    AvatarComponent,
    BadgeComponent,
    ButtonDirective,
    EmptyStateComponent,
    ErrorStateComponent,
    IconButtonDirective,
    IconComponent,
    PageHeaderComponent,
    SkeletonComponent,
  ],
  templateUrl: './members.page.html',
  styleUrl: './settings.shared.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MembersPageComponent implements OnInit {
  protected readonly auth = inject(AuthService);
  private readonly api = inject(WorkspaceApi);
  private readonly confirm = inject(ConfirmService);
  private readonly toast = inject(ToastService);

  protected readonly roleLabels = ROLE_LABELS;
  protected readonly roleDescriptions = ROLE_DESCRIPTIONS;
  protected readonly formatDate = formatDate;

  protected readonly members = signal<readonly Member[] | null>(null);
  protected readonly loadError = signal<AppError | null>(null);
  protected readonly busy = signal<string | null>(null);

  protected readonly canInvite = computed(() => {
    this.auth.role();
    return this.auth.can('members.invite');
  });

  protected readonly rows = computed<readonly MemberRow[]>(() => {
    const list = this.members() ?? [];
    const me = this.auth.user()?.id;
    const actor = this.auth.role();
    const owners = list.filter((m) => m.role === 'owner').length;
    return list.map((member) => {
      const isSelf = member.userId === me;
      const lastOwner = member.role === 'owner' && owners === 1;
      let lockedReason: string | null = null;
      if (isSelf) lockedReason = 'You cannot change your own role.';
      else if (lastOwner) lockedReason = 'The last owner keeps the owner role.';
      const roleOptions =
        actor && !isSelf && !lastOwner
          ? ROLE_ORDER.filter((r) => r === member.role || canChangeRole(actor, member.role, r))
          : [member.role];
      if (!lockedReason && roleOptions.length <= 1)
        lockedReason = 'Your role cannot change this member.';
      return {
        member,
        isSelf,
        roleOptions,
        canRemove: !!actor && !isSelf && !lastOwner && canRemoveMember(actor, member.role),
        lockedReason,
      };
    });
  });

  /** Only the newest load may apply its result (no stale responses after quick changes). */
  private loadSeq = 0;

  ngOnInit(): void {
    void this.load();
  }

  protected async load(): Promise<void> {
    const id = this.auth.activeWorkspace()?.id;
    if (!id) return;
    this.loadError.set(null);
    const seq = ++this.loadSeq;
    try {
      const { members } = await firstValueFrom(this.api.members(id));
      if (seq !== this.loadSeq) return;
      const order = (r: Role) => ROLE_ORDER.indexOf(r);
      this.members.set(
        [...members].sort(
          (a, b) => order(a.role) - order(b.role) || a.displayName.localeCompare(b.displayName),
        ),
      );
    } catch (err: unknown) {
      if (seq === this.loadSeq) this.loadError.set(toAppError(err));
    }
  }

  /** Role picked in a row's select but not saved yet (keyboard browsing never saves). */
  protected readonly staged = signal<ReadonlyMap<string, Role>>(new Map());

  protected stagedRole(row: MemberRow): Role {
    return this.staged().get(row.member.userId) ?? row.member.role;
  }

  protected stage(row: MemberRow, event: Event): void {
    const role = (event.target as HTMLSelectElement).value as Role;
    this.staged.update((map) => {
      const next = new Map(map);
      if (role === row.member.role) next.delete(row.member.userId);
      else next.set(row.member.userId, role);
      return next;
    });
  }

  protected cancelStaged(row: MemberRow): void {
    this.staged.update((map) => {
      const next = new Map(map);
      next.delete(row.member.userId);
      return next;
    });
  }

  /**
   * Saves a staged role. Promotions to owner, any change that touches an owner, and every
   * demotion ask first; the API still enforces the rules (last owner, roles below the caller).
   */
  protected async saveRole(row: MemberRow): Promise<void> {
    const role = this.staged().get(row.member.userId);
    const workspaceId = this.auth.activeWorkspace()?.id;
    if (!workspaceId || !role || role === row.member.role || this.busy()) return;
    const from = ROLE_LABELS[row.member.role];
    const to = ROLE_LABELS[role];
    const demotion = ROLE_ORDER.indexOf(role) > ROLE_ORDER.indexOf(row.member.role);
    const ownerImpact = role === 'owner' || row.member.role === 'owner';
    if (demotion || ownerImpact) {
      this.busy.set(row.member.userId);
      const ok = await this.confirm.ask({
        title: `Change ${row.member.displayName} from ${from} to ${to}?`,
        message:
          role === 'owner'
            ? 'Owners can do everything, including deleting the workspace and removing you.'
            : `${row.member.displayName} keeps access but can no longer do what ${from}s can. ${ROLE_DESCRIPTIONS[role]}`,
        confirmLabel: `Make ${to}`,
        tone: demotion ? 'danger' : 'default',
      });
      this.busy.set(null);
      if (!ok) return;
    }
    this.busy.set(row.member.userId);
    try {
      const updated = await firstValueFrom(
        this.api.updateRole(workspaceId, row.member.userId, role),
      );
      this.members.update(
        (list) => list?.map((m) => (m.userId === updated.userId ? updated : m)) ?? null,
      );
      this.cancelStaged(row);
      this.toast.success(`${updated.displayName} is now ${ROLE_LABELS[updated.role]}`);
    } catch (err: unknown) {
      this.toast.error('Role not changed', { description: toAppError(err).message });
      this.cancelStaged(row);
      await this.load();
    } finally {
      this.busy.set(null);
    }
  }

  protected async remove(row: MemberRow): Promise<void> {
    const workspaceId = this.auth.activeWorkspace()?.id;
    if (!workspaceId || this.busy()) return;
    const ok = await this.confirm.ask({
      title: `Remove ${row.member.displayName}?`,
      message: `${row.member.email} loses access to ${this.auth.activeWorkspace()?.name ?? 'this workspace'} immediately. You can invite them again later.`,
      confirmLabel: 'Remove member',
      tone: 'danger',
    });
    if (!ok) return;
    this.busy.set(row.member.userId);
    try {
      await firstValueFrom(this.api.removeMember(workspaceId, row.member.userId));
      this.members.update((list) => list?.filter((m) => m.userId !== row.member.userId) ?? null);
      this.toast.success(`${row.member.displayName} was removed`);
    } catch (err: unknown) {
      this.toast.error('Member not removed', { description: toAppError(err).message });
      await this.load();
    } finally {
      this.busy.set(null);
    }
  }
}
