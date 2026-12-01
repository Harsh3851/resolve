import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { AuthApi } from '../../core/identity/auth-api';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { TextFieldComponent } from '../../ui/forms/text-field.component';
import { email, maxLength, minLength, required } from '../../ui/forms/validators';
import { notCommonPassword } from '../../ui/forms/password-validators';
import { AuthFormBase } from './auth-form';

@Component({
  selector: 'rs-signup-page',
  imports: [
    ReactiveFormsModule,
    RouterLink,
    ButtonDirective,
    CalloutComponent,
    IconComponent,
    TextFieldComponent,
  ],
  template: `
    @if (sentTo(); as address) {
      <div class="done" data-testid="check-email">
        <span class="done-icon" aria-hidden="true"><rs-icon name="mail" [size]="22" /></span>
        <h1 class="title" tabindex="-1">Check your email</h1>
        <p class="sub">
          We sent a confirmation link to <strong>{{ address }}</strong>. It expires in 24 hours.
        </p>
        <p class="hint">
          If an account already exists for this address, the email explains how to sign in instead.
          Nothing arrived after a few minutes? Check spam, or sign up again.
        </p>
        <a rsButton variant="primary" size="lg" [block]="true" routerLink="/auth/login"
          >Go to sign in</a
        >
      </div>
    } @else {
      <div class="head">
        <h1 class="title">Create your account</h1>
        <p class="sub">Set up a workspace for your support team. You become its owner.</p>
      </div>
      <form [formGroup]="form" (ngSubmit)="submit()" novalidate>
        <rs-text-field formControlName="displayName" label="Your name" autocomplete="name" />
        <rs-text-field
          formControlName="email"
          label="Work email"
          type="email"
          icon="mail"
          autocomplete="email"
          placeholder="name@company.com"
        />
        <rs-text-field
          formControlName="workspaceName"
          label="Workspace name"
          autocomplete="organization"
          hint="Usually your company or team name. You can change it later."
        />
        <rs-text-field
          formControlName="password"
          label="Password"
          type="password"
          autocomplete="new-password"
          [hint]="'At least ' + passwordMin + ' characters. Avoid common passwords.'"
        />
        @if (formErrorText(); as message) {
          <rs-callout tone="danger" [live]="true" data-testid="form-error">{{
            message
          }}</rs-callout>
        }
        <p class="legal" data-testid="signup-legal">
          By creating an account you agree to the
          <a class="link" routerLink="/terms" target="_blank"
            >Terms of service<span class="rs-visually-hidden"> (opens in a new tab)</span></a
          >
          and acknowledge the
          <a class="link" routerLink="/privacy" target="_blank"
            >Privacy notice<span class="rs-visually-hidden"> (opens in a new tab)</span></a
          >.
        </p>
        <button
          type="submit"
          rsButton
          variant="primary"
          size="lg"
          [block]="true"
          [loading]="pending()"
        >
          Create account
        </button>
      </form>
      <p class="alt">
        Already have an account? <a class="link" routerLink="/auth/login">Sign in</a>
      </p>
    }
  `,
  styleUrl: './auth.shared.scss',
  styles: `
    .legal {
      margin: 0;
      color: var(--rs-text-muted);
      font: var(--rs-text-body-sm);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SignupPageComponent extends AuthFormBase {
  private readonly api = inject(AuthApi);
  protected readonly passwordMin = PASSWORD_MIN_LENGTH;
  protected readonly sentTo = signal<string | null>(null);
  protected readonly form = inject(NonNullableFormBuilder).group({
    displayName: ['', [required, maxLength(100)]],
    email: ['', [required, email]],
    workspaceName: ['', [required, maxLength(100)]],
    password: [
      '',
      [required, minLength(PASSWORD_MIN_LENGTH), maxLength(PASSWORD_MAX_LENGTH), notCommonPassword],
    ],
  });

  protected submit(): Promise<void> {
    return this.attemptSubmit(this.form, async () => {
      const value = this.form.getRawValue();
      // Always 202: the response never says whether the address is already registered.
      await firstValueFrom(this.api.signup(value));
      this.sentTo.set(value.email.trim().toLowerCase());
      this.focusAfterRender('[data-testid="check-email"] h1');
    });
  }
}
