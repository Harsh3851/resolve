import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  type Session,
  type WorkspaceSummary,
} from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { type AppError, toAppError } from '../../core/api/app-error';
import { formatDateTime, formatRelative } from '../../core/format/date';
import { AuthApi } from '../../core/identity/auth-api';
import { VerificationResend } from '../../core/identity/verification-resend';
import { AuthService } from '../../core/identity/auth.service';
import { WorkspaceApi } from '../../core/identity/workspace-api';
import { AvatarComponent } from '../../ui/avatar/avatar.component';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { ConfirmService } from '../../ui/dialog/confirm.service';
import { ErrorStateComponent } from '../../ui/error-state/error-state.component';
import { TextFieldComponent } from '../../ui/forms/text-field.component';
import { notCommonPassword, passwordsMatch } from '../../ui/forms/password-validators';
import { applyServerErrors } from '../../ui/forms/server-errors';
import { maxLength, minLength, required } from '../../ui/forms/validators';
import { IconComponent } from '../../ui/icon/icon.component';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { ProfileNameFormComponent } from './profile-name-form.component';
import { SkeletonComponent } from '../../ui/skeleton/skeleton.component';
import { ToastService } from '../../ui/toast/toast.service';

/** "Chrome on macOS" from a user agent, without shipping a UA parser. */
export function describeDevice(ua: string | null): string {
  if (!ua) return 'Unknown device';
  const browser = ua.includes('Edg/')
    ? 'Edge'
    : ua.includes('Firefox/')
      ? 'Firefox'
      : ua.includes('Chrome/')
        ? 'Chrome'
        : ua.includes('Safari/')
          ? 'Safari'
          : 'Browser';
  const os = ua.includes('Windows')
    ? 'Windows'
    : /Mac OS X|Macintosh/.test(ua)
      ? 'macOS'
      : ua.includes('Android')
        ? 'Android'
        : /iPhone|iPad/.test(ua)
          ? 'iOS'
          : ua.includes('Linux')
            ? 'Linux'
            : 'unknown OS';
  return `${browser} on ${os}`;
}

@Component({
  selector: 'rs-account-page',
  imports: [
    ReactiveFormsModule,
    RouterLink,
    AvatarComponent,
    BadgeComponent,
    ButtonDirective,
    CalloutComponent,
    ErrorStateComponent,
    IconComponent,
    PageHeaderComponent,
    ProfileNameFormComponent,
    SkeletonComponent,
    TextFieldComponent,
  ],
  templateUrl: './account.page.html',
  styleUrl: './settings.shared.scss',
  styles: `
    .danger {
      border-color: var(--rs-danger-border);
    }
    .consequences {
      margin: 0;
      padding-left: 1.2rem;
      color: var(--rs-text-muted);
      font: var(--rs-text-body-sm);

      li + li {
        margin-top: var(--rs-space-1);
      }

      a {
        color: var(--rs-accent-text);
      }
    }
    .owned {
      display: flex;
      flex-wrap: wrap;
      gap: var(--rs-space-2);
      margin-top: var(--rs-space-3);
    }
    form.spaced {
      display: block;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AccountPageComponent implements OnInit {
  protected readonly auth = inject(AuthService);
  private readonly api = inject(AuthApi);
  private readonly workspaces = inject(WorkspaceApi);
  private readonly confirm = inject(ConfirmService);
  private readonly toast = inject(ToastService);

  protected readonly describeDevice = describeDevice;
  protected readonly formatRelative = formatRelative;
  protected readonly formatDateTime = formatDateTime;
  protected readonly passwordMin = PASSWORD_MIN_LENGTH;

  protected readonly sessions = signal<readonly Session[] | null>(null);
  protected readonly sessionsError = signal<AppError | null>(null);
  protected readonly revoking = signal<string | null>(null);
  protected readonly savingPassword = signal(false);
  protected readonly passwordError = signal<string | null>(null);
  protected readonly resender = new VerificationResend();
  private readonly router = inject(Router);

  protected readonly deleting = signal(false);
  protected readonly deleteError = signal<string | null>(null);
  /**
   * 409 LAST_OWNER. `message` is the generic explanation (the API's own text is never shown
   * verbatim, see app-error.ts); `blocking` lists the shared workspaces this person is the only
   * owner of, found from their member lists, so the callout can name them (null while loading).
   * Solo workspaces are not listed: they are simply deleted with the account.
   */
  protected readonly lastOwner = signal<{
    message: string;
    blocking: readonly WorkspaceSummary[] | null;
  } | null>(null);
  protected readonly blockingNames = computed(() =>
    (this.lastOwner()?.blocking ?? []).map((w) => `"${w.name}"`).join(', '),
  );

  protected readonly deleteForm = inject(NonNullableFormBuilder).group({
    confirmEmail: ['', [required]],
    password: ['', [required]],
  });

  protected readonly passwordForm = inject(NonNullableFormBuilder).group(
    {
      currentPassword: ['', [required]],
      newPassword: [
        '',
        [
          required,
          minLength(PASSWORD_MIN_LENGTH),
          maxLength(PASSWORD_MAX_LENGTH),
          notCommonPassword,
        ],
      ],
      confirm: ['', [required]],
    },
    { validators: passwordsMatch('newPassword', 'confirm') },
  );

  ngOnInit(): void {
    void this.loadSessions();
  }

  protected async loadSessions(): Promise<void> {
    this.sessionsError.set(null);
    try {
      const { sessions } = await firstValueFrom(this.api.listSessions());
      // This device first, then most recently used.
      this.sessions.set(
        [...sessions].sort(
          (a, b) =>
            Number(b.current) - Number(a.current) || b.lastUsedAt.localeCompare(a.lastUsedAt),
        ),
      );
    } catch (err: unknown) {
      this.sessionsError.set(toAppError(err));
    }
  }

  protected async revoke(session: Session): Promise<void> {
    const ok = await this.confirm.ask({
      title: 'Sign out this device?',
      message: `${describeDevice(session.userAgent)} will be signed out and must sign in again.`,
      confirmLabel: 'Sign out device',
      tone: 'danger',
    });
    if (!ok) return;
    this.revoking.set(session.id);
    try {
      await firstValueFrom(this.api.revokeSession(session.id));
      this.sessions.update((list) => list?.filter((s) => s.id !== session.id) ?? null);
      this.toast.success('Device signed out');
    } catch (err: unknown) {
      this.toast.error('Could not sign out that device', { description: toAppError(err).message });
      await this.loadSessions();
    } finally {
      this.revoking.set(null);
    }
  }

  protected async signOutEverywhere(): Promise<void> {
    const ok = await this.confirm.ask({
      title: 'Sign out everywhere?',
      message: 'Every device, including this one, is signed out.',
      confirmLabel: 'Sign out everywhere',
      tone: 'danger',
    });
    if (!ok) return;
    try {
      await this.auth.logoutEverywhere();
    } catch (err: unknown) {
      this.toast.error('Could not sign out everywhere', { description: toAppError(err).message });
    }
  }

  protected async changePassword(): Promise<void> {
    const form = this.passwordForm;
    this.passwordError.set(null);
    if (form.invalid) {
      form.markAllAsTouched();
      return;
    }
    this.savingPassword.set(true);
    try {
      const { currentPassword, newPassword } = form.getRawValue();
      await firstValueFrom(this.api.changePassword({ currentPassword, newPassword }));
      form.reset();
      this.toast.success('Password changed', {
        description: 'Every other device was signed out.',
      });
      await this.loadSessions();
    } catch (err: unknown) {
      const error = toAppError(err);
      if (error.reason === 'INVALID_CREDENTIALS') {
        form.controls.currentPassword.setErrors({ server: 'The current password is not correct.' });
        form.controls.currentPassword.markAsTouched();
      } else {
        this.passwordError.set(applyServerErrors(form, error));
      }
    } finally {
      this.savingPassword.set(false);
    }
  }

  protected async deleteAccount(): Promise<void> {
    const form = this.deleteForm;
    const email = this.auth.user()?.email ?? '';
    this.deleteError.set(null);
    this.lastOwner.set(null);
    if (form.invalid) {
      form.markAllAsTouched();
      return;
    }
    const { confirmEmail, password } = form.getRawValue();
    if (confirmEmail.trim().toLowerCase() !== email.toLowerCase()) {
      form.controls.confirmEmail.setErrors({ server: 'Type your email address exactly as shown.' });
      form.controls.confirmEmail.markAsTouched();
      return;
    }
    const ok = await this.confirm.ask({
      title: 'Delete your account permanently?',
      message:
        'You are signed out everywhere and lose access to every workspace. Workspaces where you are the only member are deleted too. This cannot be undone.',
      confirmLabel: 'Delete my account',
      tone: 'danger',
    });
    if (!ok) return;
    this.deleting.set(true);
    try {
      await firstValueFrom(this.api.deleteAccount({ confirmEmail: confirmEmail.trim(), password }));
      form.reset();
      await this.auth.accountDeleted();
    } catch (err: unknown) {
      const error = toAppError(err);
      if (error.reason === 'INVALID_CREDENTIALS') {
        form.controls.password.setErrors({ server: 'The password is not correct.' });
        form.controls.password.markAsTouched();
      } else if (error.reason === 'CONFIRMATION_MISMATCH') {
        form.controls.confirmEmail.setErrors({
          server: 'Type your email address exactly as shown.',
        });
        form.controls.confirmEmail.markAsTouched();
      } else if (error.reason === 'LAST_OWNER') {
        const message = error.message;
        this.lastOwner.set({ message, blocking: null });
        void this.loadBlockingWorkspaces(message);
      } else {
        this.deleteError.set(applyServerErrors(form, error));
      }
    } finally {
      this.deleting.set(false);
    }
  }

  /** Owned workspaces with other members and no other owner: the ones that block deletion. */
  private async loadBlockingWorkspaces(message: string): Promise<void> {
    const me = this.auth.user()?.id;
    const owned = this.auth.workspaces().filter((w) => w.role === 'owner');
    const checks = await Promise.all(
      owned.map(async (w) => {
        try {
          const { members } = await firstValueFrom(this.workspaces.members(w.id));
          const otherOwners = members.filter((m) => m.role === 'owner' && m.userId !== me);
          return members.length > 1 && otherOwners.length === 0 ? w : null;
        } catch {
          return null;
        }
      }),
    );
    if (this.lastOwner()?.message !== message) return;
    this.lastOwner.set({ message, blocking: checks.filter((w) => w !== null) });
  }

  /** Opens Leave or delete for one of the workspaces this person owns. */
  protected async manageWorkspace(workspaceId: string): Promise<void> {
    try {
      if (this.auth.activeWorkspace()?.id !== workspaceId) {
        await this.auth.switchWorkspace(workspaceId);
      }
      await this.router.navigateByUrl('/settings/danger');
    } catch (err: unknown) {
      this.toast.error('Could not open that workspace', { description: toAppError(err).message });
    }
  }

  protected async resendVerification(): Promise<void> {
    // The failure message shows inline next to the (possibly paused) button.
    await this.resender.send();
  }
}
