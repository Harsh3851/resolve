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

  ngOnInit(): void {
    void this.load();
  }

  protected async load(): Promise<void> {
    const id = this.auth.activeWorkspace()?.id;
    if (!id) return;
    this.loadError.set(null);
    try {
      const { members } = await firstValueFrom(this.api.members(id));
      const order = (r: Role) => ROLE_ORDER.indexOf(r);
      this.members.set(
        [...members].sort(
          (a, b) => order(a.role) - order(b.role) || a.displayName.localeCompare(b.displayName),
        ),
      );
    } catch (err: unknown) {
      this.loadError.set(toAppError(err));
    }
  }

  protected async changeRole(row: MemberRow, event: Event): Promise<void> {
    const select = event.target as HTMLSelectElement;
    const role = select.value as Role;
    const workspaceId = this.auth.activeWorkspace()?.id;
    if (!workspaceId || role === row.member.role) return;
    if (role === 'owner') {
      const ok = await this.confirm.ask({
        title: `Make ${row.member.displayName} an owner?`,
        message: 'Owners can do everything, including deleting the workspace and removing you.',
        confirmLabel: 'Make owner',
      });
      if (!ok) {
        select.value = row.member.role;
        return;
      }
    }
    this.busy.set(row.member.userId);
    try {
      const updated = await firstValueFrom(
        this.api.updateRole(workspaceId, row.member.userId, role),
      );
      this.members.update(
        (list) => list?.map((m) => (m.userId === updated.userId ? updated : m)) ?? null,
      );
      this.toast.success(`${updated.displayName} is now ${ROLE_LABELS[updated.role]}`);
    } catch (err: unknown) {
      select.value = row.member.role;
      this.toast.error('Role not changed', { description: toAppError(err).message });
      await this.load();
    } finally {
      this.busy.set(null);
    }
  }

  protected async remove(row: MemberRow): Promise<void> {
    const workspaceId = this.auth.activeWorkspace()?.id;
    if (!workspaceId) return;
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
