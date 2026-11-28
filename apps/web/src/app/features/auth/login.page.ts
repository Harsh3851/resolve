import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { TextFieldComponent } from '../../ui/forms/text-field.component';
import { AuthFormBase } from './auth-form';
import { email, required } from '../../ui/forms/validators';

@Component({
  selector: 'rs-login-page',
  imports: [ReactiveFormsModule, RouterLink, ButtonDirective, CalloutComponent, TextFieldComponent],
  template: `
    <div class="head">
      <h1 class="title">Sign in</h1>
      <p class="sub">Welcome back. Sign in to your workspace.</p>
    </div>
    <form [formGroup]="form" (ngSubmit)="attemptSubmit(form)" novalidate>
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
        <a class="link" routerLink="/forgot-password">Forgot password?</a>
      </div>
      @if (notConnected()) {
        <rs-callout
          tone="info"
          heading="Sign-in is not connected yet"
          [live]="true"
          data-testid="not-connected"
        >
          Accounts arrive in the next release. Nothing was sent.
        </rs-callout>
      }
      <button type="submit" rsButton variant="primary" size="lg" [block]="true">Sign in</button>
    </form>
    <p class="alt">New to Resolve? <a class="link" routerLink="/signup">Create an account</a></p>
  `,
  styleUrl: './auth.shared.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LoginPageComponent extends AuthFormBase {
  protected readonly form = inject(NonNullableFormBuilder).group({
    email: ['', [required, email]],
    password: ['', [required]],
  });
}
