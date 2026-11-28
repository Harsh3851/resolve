import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { TextFieldComponent } from '../../ui/forms/text-field.component';
import { AuthFormBase } from './auth-form';
import { email, required } from '../../ui/forms/validators';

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
    <div class="head">
      <h1 class="title">Reset your password</h1>
      <p class="sub">Enter your work email and we will send a link to choose a new password.</p>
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
      @if (notConnected()) {
        <rs-callout
          tone="info"
          heading="Password reset is not connected yet"
          [live]="true"
          data-testid="not-connected"
        >
          Accounts arrive in the next release. No email was sent.
        </rs-callout>
      }
      <button type="submit" rsButton variant="primary" size="lg" [block]="true">
        Send reset link
      </button>
    </form>
    <p class="alt">
      <a class="link back" routerLink="/login"
        ><rs-icon name="arrow-left" [size]="14" /> Back to sign in</a
      >
    </p>
  `,
  styleUrl: './auth.shared.scss',
  styles: `
    .back {
      display: inline-flex;
      align-items: center;
      gap: var(--rs-space-1);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ForgotPasswordPageComponent extends AuthFormBase {
  protected readonly form = inject(NonNullableFormBuilder).group({
    email: ['', [required, email]],
  });
}
