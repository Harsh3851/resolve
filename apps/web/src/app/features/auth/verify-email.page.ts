import { ChangeDetectionStrategy, Component, OnInit, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { type AppError, toAppError } from '../../core/api/app-error';
import { AuthApi } from '../../core/identity/auth-api';
import { AuthService } from '../../core/identity/auth.service';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { takeFragmentToken } from './fragment-token';

type State = 'verifying' | 'verified' | 'failed' | 'missing';

@Component({
  selector: 'rs-verify-email-page',
  imports: [RouterLink, ButtonDirective, CalloutComponent, IconComponent],
  template: `
    @switch (state()) {
      @case ('verifying') {
        <div class="done" aria-busy="true" data-testid="verify-pending">
          <span class="done-icon" aria-hidden="true"><rs-icon name="mail" [size]="22" /></span>
          <h1 class="title">Confirming your email…</h1>
          <p class="sub" role="status">This takes a second.</p>
        </div>
      }
      @case ('verified') {
        <div class="done" data-testid="verify-done">
          <span class="done-icon ok" aria-hidden="true"
            ><rs-icon name="circle-check" [size]="22"
          /></span>
          <h1 class="title" tabindex="-1">Email confirmed</h1>
          <p class="sub">You can now invite teammates and connect channels.</p>
          @if (auth.status() === 'authenticated') {
            <a rsButton variant="primary" size="lg" [block]="true" routerLink="/inbox"
              >Continue to Resolve</a
            >
          } @else {
            <a rsButton variant="primary" size="lg" [block]="true" routerLink="/auth/login"
              >Sign in</a
            >
          }
        </div>
      }
      @default {
        <div class="done" data-testid="verify-failed">
          <span class="done-icon warn" aria-hidden="true"><rs-icon name="link" [size]="22" /></span>
          <h1 class="title" tabindex="-1">
            {{ state() === 'missing' ? 'This link is incomplete' : 'This link no longer works' }}
          </h1>
          <p class="sub">{{ failureText() }}</p>
          @if (resent()) {
            <rs-callout tone="success" [live]="true" data-testid="resent">
              A new confirmation link is on its way. Earlier links no longer work.
            </rs-callout>
          } @else if (auth.status() === 'authenticated') {
            <button
              type="button"
              rsButton
              variant="primary"
              size="lg"
              [block]="true"
              [loading]="resending()"
              (click)="resend()"
            >
              Send a new link
            </button>
          } @else {
            <a
              rsButton
              variant="primary"
              size="lg"
              [block]="true"
              routerLink="/auth/login"
              [queryParams]="{ returnUrl: '/inbox' }"
            >
              Sign in to send a new link
            </a>
          }
          @if (resendError(); as e) {
            <rs-callout tone="danger" [live]="true">{{ e.message }}</rs-callout>
          }
        </div>
      }
    }
  `,
  styleUrl: './auth.shared.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class VerifyEmailPageComponent implements OnInit {
  protected readonly auth = inject(AuthService);
  private readonly api = inject(AuthApi);
  private readonly token = takeFragmentToken();

  protected readonly state = signal<State>(this.token ? 'verifying' : 'missing');
  protected readonly error = signal<AppError | null>(null);
  protected readonly resending = signal(false);
  protected readonly resent = signal(false);
  protected readonly resendError = signal<AppError | null>(null);

  protected failureText(): string {
    if (this.state() === 'missing') return 'Open the link from the email again.';
    const e = this.error();
    return e && e.reason !== 'TOKEN_INVALID'
      ? e.message
      : 'Confirmation links work once and expire after 24 hours.';
  }

  ngOnInit(): void {
    void this.init();
  }

  private async init(): Promise<void> {
    // Knowing whether someone is signed in decides the follow-up actions.
    await this.auth.ensureRestored();
    if (!this.token) return;
    try {
      await firstValueFrom(this.api.verifyEmail(this.token));
      this.state.set('verified');
      if (this.auth.status() === 'authenticated') await this.auth.loadMe();
    } catch (err: unknown) {
      this.error.set(toAppError(err));
      this.state.set('failed');
    }
  }

  protected async resend(): Promise<void> {
    this.resending.set(true);
    this.resendError.set(null);
    try {
      await firstValueFrom(this.api.resendVerification());
      this.resent.set(true);
    } catch (err: unknown) {
      this.resendError.set(toAppError(err));
    } finally {
      this.resending.set(false);
    }
  }
}
