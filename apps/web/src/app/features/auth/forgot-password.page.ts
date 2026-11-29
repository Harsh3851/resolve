import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { AuthApi } from '../../core/identity/auth-api';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { TextFieldComponent } from '../../ui/forms/text-field.component';
import { email, required } from '../../ui/forms/validators';
import { AuthFormBase } from './auth-form';

@Component({
  selector: 'rs-forgot-password-page',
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
      <div class="done" data-testid="reset-sent">
        <span class="done-icon" aria-hidden="true"><rs-icon name="mail" [size]="22" /></span>
        <h1 class="title" tabindex="-1">Check your email</h1>
        <p class="sub">
          If an account exists for <strong>{{ address }}</strong>, we sent a link to choose a new
          password. It works once and expires in 30 minutes.
        </p>
        <a rsButton variant="secondary" size="lg" [block]="true" routerLink="/auth/login"
          >Back to sign in</a
        >
      </div>
    } @else {
      <div class="head">
        <h1 class="title">Reset your password</h1>
        <p class="sub">Enter your work email and we will send a link to choose a new password.</p>
      </div>
      <form [formGroup]="form" (ngSubmit)="submit()" novalidate>
        <rs-text-field
          formControlName="email"
          label="Work email"
          type="email"
          icon="mail"
          autocomplete="email"
          placeholder="name@company.com"
        />
        @if (formErrorText(); as message) {
          <rs-callout tone="danger" [live]="true" data-testid="form-error">{{
            message
          }}</rs-callout>
        }
        <button
          type="submit"
          rsButton
          variant="primary"
          size="lg"
          [block]="true"
          [loading]="pending()"
        >
          Send reset link
        </button>
      </form>
      <p class="alt">
        <a class="link back" routerLink="/auth/login"
          ><rs-icon name="arrow-left" [size]="14" /> Back to sign in</a
        >
      </p>
    }
  `,
  styleUrl: './auth.shared.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ForgotPasswordPageComponent extends AuthFormBase {
  private readonly api = inject(AuthApi);
  protected readonly sentTo = signal<string | null>(null);
  protected readonly form = inject(NonNullableFormBuilder).group({
    email: ['', [required, email]],
  });

  protected submit(): Promise<void> {
    return this.attemptSubmit(this.form, async () => {
      const { email: address } = this.form.getRawValue();
      // Always 202, so the page never reveals whether the address has an account.
      await firstValueFrom(this.api.forgotPassword(address));
      this.sentTo.set(address.trim().toLowerCase());
      this.focusAfterRender('[data-testid="reset-sent"] h1');
    });
  }
}
