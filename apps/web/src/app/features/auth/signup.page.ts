import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { TextFieldComponent } from '../../ui/forms/text-field.component';
import { AuthFormBase } from './auth-form';
import { email, maxLength, minLength, required } from '../../ui/forms/validators';

/** Password policy from docs/ARCHITECTURE.md section 5 (the API enforces it in Phase 2). */
export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 128;

@Component({
  selector: 'rs-signup-page',
  imports: [ReactiveFormsModule, RouterLink, ButtonDirective, CalloutComponent, TextFieldComponent],
  template: `
    <div class="head">
      <h1 class="title">Create your account</h1>
      <p class="sub">Set up a workspace for your support team. You become its owner.</p>
    </div>
    <form [formGroup]="form" (ngSubmit)="attemptSubmit(form)" novalidate>
      <rs-text-field formControlName="name" label="Your name" autocomplete="name" />
      <rs-text-field
        formControlName="email"
        label="Work email"
        type="email"
        icon="mail"
        autocomplete="email"
        placeholder="name@company.com"
      />
      <rs-text-field
        formControlName="workspace"
        label="Workspace name"
        autocomplete="organization"
        hint="Usually your company or team name. You can change it later."
      />
      <rs-text-field
        formControlName="password"
        label="Password"
        type="password"
        autocomplete="new-password"
        [hint]="'At least ' + passwordMin + ' characters.'"
      />
      @if (notConnected()) {
        <rs-callout
          tone="info"
          heading="Sign-up is not connected yet"
          [live]="true"
          data-testid="not-connected"
        >
          Accounts and workspaces arrive in the next release. Nothing was sent or stored.
        </rs-callout>
      }
      <button type="submit" rsButton variant="primary" size="lg" [block]="true">
        Create account
      </button>
    </form>
    <p class="alt">Already have an account? <a class="link" routerLink="/login">Sign in</a></p>
  `,
  styleUrl: './auth.shared.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SignupPageComponent extends AuthFormBase {
  protected readonly passwordMin = PASSWORD_MIN;
  protected readonly form = inject(NonNullableFormBuilder).group({
    name: ['', [required, maxLength(80)]],
    email: ['', [required, email]],
    workspace: ['', [required, maxLength(80)]],
    password: ['', [required, minLength(PASSWORD_MIN), maxLength(PASSWORD_MAX)]],
  });
}
