import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule } from '@angular/forms';
import { type Invite, type Role, canAssignRole } from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { type AppError, toAppError } from '../../core/api/app-error';
import { formatDate } from '../../core/format/date';
import { AuthService } from '../../core/identity/auth.service';
import { ROLE_DESCRIPTIONS, ROLE_LABELS, ROLE_ORDER } from '../../core/identity/roles';
import { WorkspaceApi } from '../../core/identity/workspace-api';
import { BadgeComponent, type BadgeTone } from '../../ui/badge/badge.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { ConfirmService } from '../../ui/dialog/confirm.service';
import { EmptyStateComponent } from '../../ui/empty-state/empty-state.component';
import { ErrorStateComponent } from '../../ui/error-state/error-state.component';
import { SelectComponent, type SelectOption } from '../../ui/forms/select.component';
import { TextFieldComponent } from '../../ui/forms/text-field.component';
import { applyServerErrors } from '../../ui/forms/server-errors';
import { email, required } from '../../ui/forms/validators';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { SkeletonComponent } from '../../ui/skeleton/skeleton.component';
import { ToastService } from '../../ui/toast/toast.service';

const STATUS_TONE: Record<Invite['status'], BadgeTone> = {
  pending: 'info',
  accepted: 'success',
  revoked: 'neutral',
  expired: 'warning',
};

@Component({
  selector: 'rs-invites-page',
  imports: [
    ReactiveFormsModule,
    BadgeComponent,
    ButtonDirective,
    CalloutComponent,
    EmptyStateComponent,
    ErrorStateComponent,
    PageHeaderComponent,
    SelectComponent,
    SkeletonComponent,
    TextFieldComponent,
  ],
  templateUrl: './invites.page.html',
  styleUrl: './settings.shared.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class InvitesPageComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly api = inject(WorkspaceApi);
  private readonly confirm = inject(ConfirmService);
  private readonly toast = inject(ToastService);

  protected readonly roleLabels = ROLE_LABELS;
  protected readonly statusTone = STATUS_TONE;
  protected readonly formatDate = formatDate;
  protected readonly invites = signal<readonly Invite[] | null>(null);
  protected readonly loadError = signal<AppError | null>(null);
  protected readonly sending = signal(false);
  protected readonly formError = signal<string | null>(null);
  protected readonly revoking = signal<string | null>(null);
  protected readonly nextBefore = signal<string | null>(null);
  protected readonly loadingMore = signal(false);

  /** Revoking an invite above one's own role is refused by the API, so it is not offered. */
  protected canRevoke(invite: Invite): boolean {
    const actor = this.auth.role();
    return invite.status === 'pending' && !!actor && canAssignRole(actor, invite.role);
  }

  /** Roles the caller may invite (strictly below their own; owners: any). */
  protected readonly roleOptions = computed<readonly SelectOption[]>(() => {
    const actor = this.auth.role();
    return ROLE_ORDER.filter((r) => !!actor && canAssignRole(actor, r)).map((r) => ({
      value: r,
      label: ROLE_LABELS[r],
    }));
  });

  protected readonly roleHint = signal(ROLE_DESCRIPTIONS.agent);

  protected readonly form = inject(NonNullableFormBuilder).group({
    email: ['', [required, email]],
    role: ['agent', [required]],
  });

  /** Only the newest load may apply its result (no stale responses after quick changes). */
  private loadSeq = 0;

  ngOnInit(): void {
    this.form.controls.role.valueChanges.subscribe((role) => {
      this.roleHint.set(role in ROLE_DESCRIPTIONS ? ROLE_DESCRIPTIONS[role as Role] : '');
    });
    const options = this.roleOptions();
    if (!options.some((o) => o.value === this.form.controls.role.value)) {
      this.form.controls.role.setValue(options[options.length - 1]?.value ?? '');
    }
    void this.load();
  }

  protected async load(): Promise<void> {
    const id = this.auth.activeWorkspace()?.id;
    if (!id) return;
    this.loadError.set(null);
    const seq = ++this.loadSeq;
    try {
      const page = await firstValueFrom(this.api.invites(id));
      if (seq !== this.loadSeq) return;
      this.invites.set(page.invites);
      this.nextBefore.set(page.nextBefore ?? null);
    } catch (err: unknown) {
      if (seq === this.loadSeq) this.loadError.set(toAppError(err));
    }
  }

  protected async loadMore(): Promise<void> {
    const id = this.auth.activeWorkspace()?.id;
    const before = this.nextBefore();
    if (!id || !before) return;
    this.loadingMore.set(true);
    try {
      const page = await firstValueFrom(this.api.invites(id, before));
      this.invites.update((list) => [...(list ?? []), ...page.invites]);
      this.nextBefore.set(page.nextBefore ?? null);
    } catch (err: unknown) {
      this.toast.error('Could not load more invitations', { description: toAppError(err).message });
    } finally {
      this.loadingMore.set(false);
    }
  }

  protected async send(): Promise<void> {
    const id = this.auth.activeWorkspace()?.id;
    this.formError.set(null);
    if (!id) return;
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }
    this.sending.set(true);
    try {
      const { email: address, role } = this.form.getRawValue();
      const invite = await firstValueFrom(
        this.api.createInvite(id, { email: address, role: role as Role }),
      );
      // The API replaces a pending invite for the same email.
      this.invites.update((list) => [
        invite,
        ...(list ?? []).filter((i) => !(i.email === invite.email && i.status === 'pending')),
      ]);
      this.form.reset({ email: '', role });
      this.toast.success(`Invitation sent to ${invite.email}`);
    } catch (err: unknown) {
      const error = toAppError(err);
      if (error.reason === 'ALREADY_MEMBER') {
        this.form.controls.email.setErrors({ server: error.message });
        this.form.controls.email.markAsTouched();
      } else {
        this.formError.set(applyServerErrors(this.form, error));
      }
    } finally {
      this.sending.set(false);
    }
  }

  protected async revoke(invite: Invite): Promise<void> {
    const id = this.auth.activeWorkspace()?.id;
    if (!id) return;
    const ok = await this.confirm.ask({
      title: `Revoke the invitation for ${invite.email}?`,
      message: 'The link in their email stops working. You can invite them again later.',
      confirmLabel: 'Revoke invitation',
      tone: 'danger',
    });
    if (!ok) return;
    this.revoking.set(invite.id);
    try {
      await firstValueFrom(this.api.revokeInvite(id, invite.id));
      this.invites.update(
        (list) =>
          list?.map((i) => (i.id === invite.id ? { ...i, status: 'revoked' as const } : i)) ?? null,
      );
      this.toast.success('Invitation revoked');
    } catch (err: unknown) {
      this.toast.error('Invitation not revoked', { description: toAppError(err).message });
      await this.load();
    } finally {
      this.revoking.set(null);
    }
  }
}
