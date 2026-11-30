import { HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { Injector, runInInjectionContext } from '@angular/core';
import { TestBed, fakeAsync, tick } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { AppErrorException, toAppError } from '../api/app-error';
import { AuthApi } from './auth-api';
import {
  DELIVERY_COOLDOWN_MS,
  DELIVERY_FAILED_MESSAGE,
  VerificationResend,
  resendFailure,
} from './verification-resend';

const deliveryFailed = (retryAfter?: string) =>
  new HttpErrorResponse({
    status: 503,
    error: {
      error: {
        code: 'SERVICE_UNAVAILABLE',
        reason: 'EMAIL_DELIVERY_FAILED',
        message: 'budget exhausted',
        requestId: 'r1',
      },
    },
    ...(retryAfter ? { headers: new HttpHeaders({ 'Retry-After': retryAfter }) } : {}),
  });

describe('resendFailure', () => {
  it('explains a 503 with reason EMAIL_DELIVERY_FAILED plainly and pauses for at least a minute', () => {
    const failure = resendFailure(toAppError(deliveryFailed()));
    expect(failure.message).toBe(DELIVERY_FAILED_MESSAGE);
    expect(failure.cooldownMs).toBe(DELIVERY_COOLDOWN_MS);
  });

  it('honours a longer Retry-After', () => {
    expect(resendFailure(toAppError(deliveryFailed('300'))).cooldownMs).toBe(300_000);
  });

  it('lets other failures be retried at once', () => {
    const failure = resendFailure(toAppError(new HttpErrorResponse({ status: 500 })));
    expect(failure.cooldownMs).toBe(0);
  });
});

describe('VerificationResend', () => {
  let calls: number;
  let respond: () => ReturnType<AuthApi['resendVerification']>;

  function create(): VerificationResend {
    TestBed.configureTestingModule({
      providers: [
        {
          provide: AuthApi,
          useValue: {
            resendVerification: () => {
              calls++;
              return respond();
            },
          },
        },
      ],
    });
    return runInInjectionContext(TestBed.inject(Injector), () => new VerificationResend());
  }

  beforeEach(() => {
    calls = 0;
  });

  it('pauses after a delivery failure, never retries by itself, and re-enables after the cooldown', fakeAsync(() => {
    respond = () => throwError(() => new AppErrorException(toAppError(deliveryFailed())));
    const resend = create();

    void resend.send();
    tick();
    expect(resend.state()).toBe('paused');
    expect(resend.error()).toBe(DELIVERY_FAILED_MESSAGE);
    expect(calls).toBe(1);

    // Clicking again while paused sends nothing.
    void resend.send();
    tick(DELIVERY_COOLDOWN_MS - 1);
    expect(calls).toBe(1);
    expect(resend.state()).toBe('paused');

    tick(1);
    expect(resend.state()).toBe('idle');
    expect(calls).toBe(1);
    // The explanation stays until the next attempt.
    expect(resend.error()).toBe(DELIVERY_FAILED_MESSAGE);

    respond = () => of({ status: 'accepted' as const });
    void resend.send();
    tick();
    expect(resend.state()).toBe('sent');
    expect(resend.error()).toBeNull();
    expect(calls).toBe(2);
  }));
});
