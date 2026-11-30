import { DestroyRef, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { type AppError, toAppError } from '../api/app-error';
import { AuthApi } from './auth-api';

/** How long the resend button stays off after the platform could not send the email. */
export const DELIVERY_COOLDOWN_MS = 60_000;

export const DELIVERY_FAILED_MESSAGE =
  'We could not send the email right now. Nothing changed; try again later.';

export interface ResendFailure {
  readonly message: string;
  /** 0: the person may try again at once. */
  readonly cooldownMs: number;
}

/**
 * What to show after a failed "send a new confirmation link". A new account's verification
 * mail can answer 503 with reason EMAIL_DELIVERY_FAILED when the platform's verification budget is used
 * up: say so plainly and pause the button (honouring Retry-After) instead of inviting
 * repeated clicks. Rate limits pause it too. Nothing ever retries automatically.
 */
export function resendFailure(error: AppError): ResendFailure {
  const retryAfterMs = (error.retryAfterSeconds ?? 0) * 1000;
  if (error.reason === 'EMAIL_DELIVERY_FAILED') {
    return {
      message: DELIVERY_FAILED_MESSAGE,
      cooldownMs: Math.max(DELIVERY_COOLDOWN_MS, retryAfterMs),
    };
  }
  if (error.status === 429) return { message: error.message, cooldownMs: retryAfterMs };
  return { message: error.message, cooldownMs: 0 };
}

export type ResendState = 'idle' | 'sending' | 'sent' | 'paused';

/**
 * Resend-verification state shared by the shell banner, the account page and the verify
 * page. Create it in an injection context. One request at a time; after a delivery failure
 * the button is paused for the cooldown and the message stays until the next attempt.
 */
export class VerificationResend {
  private readonly api = inject(AuthApi);
  private timer: ReturnType<typeof setTimeout> | null = null;

  readonly state = signal<ResendState>('idle');
  readonly error = signal<string | null>(null);

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      if (this.timer) clearTimeout(this.timer);
    });
  }

  /** Resolves with the failure (for a toast), or null on success or when not allowed now. */
  async send(): Promise<ResendFailure | null> {
    const state = this.state();
    if (state === 'sending' || state === 'paused') return null;
    this.state.set('sending');
    this.error.set(null);
    try {
      await firstValueFrom(this.api.resendVerification());
      this.state.set('sent');
      return null;
    } catch (err: unknown) {
      const failure = resendFailure(toAppError(err));
      this.error.set(failure.message);
      if (failure.cooldownMs > 0) {
        this.state.set('paused');
        this.timer = setTimeout(() => {
          this.timer = null;
          this.state.set('idle');
        }, failure.cooldownMs);
      } else {
        this.state.set('idle');
      }
      return failure;
    }
  }
}
