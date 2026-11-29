import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { AuthService } from '../../core/identity/auth.service';
import { safeReturnUrl } from '../../core/identity/guards';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { TextFieldComponent } from '../../ui/forms/text-field.component';
import { email, required } from '../../ui/forms/validators';
import { AuthFormBase } from './auth-form';

const NOTICES: Record<string, { tone: 'info' | 'success' | 'warning'; text: string }> = {
  expired: {
    tone: 'warning',
    text: 'Your session ended. Sign in again to pick up where you left off.',
  },
  'signed-out': { tone: 'info', text: 'You are signed out.' },
  'signed-out-everywhere': {
    tone: 'info',
    text: 'You are signed out on every device. Sign in again on the devices you use.',
  },
  'password-reset': {
    tone: 'success',
    text: 'Password updated. Every session was signed out, so sign in with the new password.',
  },
  'logout-pending': {
    tone: 'warning',
    text: 'You are signed out here, but Resolve could not be reached to end the session on the server. It is ended automatically the next time this device connects.',
  },
};

@Component({
  selector: 'rs-login-page',
  imports: [ReactiveFormsModule, RouterLink, ButtonDirective, CalloutComponent, TextFieldComponent],
  template: `
    <div class="head">
      <h1 class="title">Sign in</h1>
      <p class="sub">Welcome back. Sign in to your workspace.</p>
    </div>
    @if (notice(); as n) {
      <rs-callout class="notice" [tone]="n.tone" [live]="true" data-testid="login-notice">
        {{ n.text }}
        @if (reason() === 'logout-pending') {
          <button
            rsCalloutActions
            type="button"
            rsButton
            size="sm"
            variant="secondary"
            [loading]="retrying()"
            (click)="retryLogout()"
          >
            Retry now
          </button>
        }
      </rs-callout>
    }
    <form [formGroup]="form" (ngSubmit)="submit()" novalidate>
      <rs-text-field
        formControlName="email"
        label="Work email"
        type="email"
        icon="mail"
        autocomplete="email"
        placeholder="name@company.com"
      />
      <rs-text-field
        formControlName="password"
        label="Password"
        type="password"
        autocomplete="current-password"
      />
      <div class="row">
        <a class="link" routerLink="/auth/forgot-password">Forgot password?</a>
      </div>
      @if (formErrorText(); as message) {
        <rs-callout tone="danger" [live]="true" data-testid="form-error">{{ message }}</rs-callout>
      }
      <button
        type="submit"
        rsButton
        variant="primary"
        size="lg"
        [block]="true"
        [loading]="pending()"
      >
        Sign in
      </button>
    </form>
    <p class="alt">
      New to Resolve? <a class="link" routerLink="/auth/signup">Create an account</a>
    </p>
  `,
  styleUrl: './auth.shared.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LoginPageComponent extends AuthFormBase {
  /** Query parameters, bound by withComponentInputBinding. */
  readonly returnUrl = input<string>();
  readonly reason = input<string>();

  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);

  protected readonly notice = computed(() => NOTICES[this.reason() ?? ''] ?? null);
  protected readonly form = inject(NonNullableFormBuilder).group({
    email: ['', [required, email]],
    password: ['', [required]],
  });

  protected readonly retrying = signal(false);

  /** Retries the server sign-out that failed (the refresh cookie may still be valid). */
  protected async retryLogout(): Promise<void> {
    this.retrying.set(true);
    const ended = await this.auth.serverLogout();
    this.retrying.set(false);
    if (ended) {
      await this.router.navigate([], { queryParams: { reason: 'signed-out' }, replaceUrl: true });
    }
  }

  protected submit(): Promise<void> {
    return this.attemptSubmit(this.form, async () => {
      await this.auth.login(this.form.getRawValue());
      await this.router.navigateByUrl(safeReturnUrl(this.returnUrl() ?? null));
    });
  }
}
