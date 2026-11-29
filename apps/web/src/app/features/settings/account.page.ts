import { ChangeDetectionStrategy, Component, OnInit, inject, signal } from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule } from '@angular/forms';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, type Session } from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { type AppError, toAppError } from '../../core/api/app-error';
import { formatDateTime, formatRelative } from '../../core/format/date';
import { AuthApi } from '../../core/identity/auth-api';
import { AuthService } from '../../core/identity/auth.service';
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
    AvatarComponent,
    BadgeComponent,
    ButtonDirective,
    CalloutComponent,
    ErrorStateComponent,
    IconComponent,
    PageHeaderComponent,
    SkeletonComponent,
    TextFieldComponent,
  ],
  templateUrl: './account.page.html',
  styleUrl: './settings.shared.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AccountPageComponent implements OnInit {
  protected readonly auth = inject(AuthService);
  private readonly api = inject(AuthApi);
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
  protected readonly resend = signal<'idle' | 'sending' | 'sent'>('idle');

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

  protected async resendVerification(): Promise<void> {
    this.resend.set('sending');
    try {
      await firstValueFrom(this.api.resendVerification());
      this.resend.set('sent');
    } catch (err: unknown) {
      this.resend.set('idle');
      this.toast.error('Could not send the link', { description: toAppError(err).message });
    }
  }
}
