import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { AuthApi } from '../../core/identity/auth-api';
import { AuthService } from '../../core/identity/auth.service';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { TextFieldComponent } from '../../ui/forms/text-field.component';
import { notCommonPassword, passwordsMatch } from '../../ui/forms/password-validators';
import { maxLength, minLength, required } from '../../ui/forms/validators';
import { AuthFormBase } from './auth-form';
import { takeFragmentToken } from './fragment-token';

@Component({
  selector: 'rs-reset-password-page',
  imports: [
    ReactiveFormsModule,
    RouterLink,
    ButtonDirective,
    CalloutComponent,
    IconComponent,
    TextFieldComponent,
  ],
  template: `
    @if (!token) {
      <div class="done" data-testid="reset-invalid">
        <span class="done-icon warn" aria-hidden="true"><rs-icon name="link" [size]="22" /></span>
        <h1 class="title">This reset link is incomplete</h1>
        <p class="sub">Open the link from the email again, or request a new one.</p>
        <a rsButton variant="primary" size="lg" [block]="true" routerLink="/auth/forgot-password"
          >Request a new link</a
        >
      </div>
    } @else {
      <div class="head">
        <h1 class="title">Choose a new password</h1>
        <p class="sub">After saving, every device signed in to your account is signed out.</p>
      </div>
      <form [formGroup]="form" (ngSubmit)="submit()" novalidate>
        <rs-text-field
          formControlName="password"
          label="New password"
          type="password"
          autocomplete="new-password"
          [hint]="'At least ' + passwordMin + ' characters. Avoid common passwords.'"
        />
        <rs-text-field
          formControlName="confirm"
          label="Confirm new password"
          type="password"
          autocomplete="new-password"
        />
        @if (formErrorText(); as message) {
          <rs-callout tone="danger" [live]="true" data-testid="form-error">
            {{ message }}
            @if (formError()?.reason === 'TOKEN_INVALID') {
              <a class="link" routerLink="/auth/forgot-password">Request a new link</a>
            }
          </rs-callout>
        }
        <button
          type="submit"
          rsButton
          variant="primary"
          size="lg"
          [block]="true"
          [loading]="pending()"
        >
          Save new password
        </button>
      </form>
    }
  `,
  styleUrl: './auth.shared.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ResetPasswordPageComponent extends AuthFormBase {
  private readonly api = inject(AuthApi);
  private readonly router = inject(Router);
  private readonly auth = inject(AuthService);
  protected readonly token = takeFragmentToken();
  protected readonly passwordMin = PASSWORD_MIN_LENGTH;
  protected readonly done = signal(false);
  protected readonly form = inject(NonNullableFormBuilder).group(
    {
      password: [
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
    { validators: passwordsMatch('password', 'confirm') },
  );

  protected submit(): Promise<void> {
    const token = this.token;
    if (!token) return Promise.resolve();
    return this.attemptSubmit(this.form, async () => {
      await firstValueFrom(
        this.api.resetPassword({ token, password: this.form.getRawValue().password }),
      );
      if (this.auth.status() === 'authenticated') {
        // The reset revoked every session, including this tab's: end it here and in other tabs.
        this.auth.endLocalSession('password-reset');
        return;
      }
      await this.router.navigate(['/auth/login'], { queryParams: { reason: 'password-reset' } });
    });
  }
}
