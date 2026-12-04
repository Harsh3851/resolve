import { HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import type { ErrorReason } from '@resolve/shared';
import { toAppError } from '../../core/api/app-error';
import { demoRetryText, demoStartErrorMessage } from './demo-start-error';

/* /demo: the refusal message names the limit that was hit and when to retry (finding F8b). */

function refusal(status: number, retryAfter: number | null, reason?: ErrorReason) {
  return toAppError(
    new HttpErrorResponse({
      status,
      headers: new HttpHeaders(retryAfter === null ? {} : { 'retry-after': String(retryAfter) }),
      error: {
        error: {
          code: status === 429 ? 'RATE_LIMITED' : 'SERVICE_UNAVAILABLE',
          message: 'server wording, never shown',
          ...(reason ? { reason } : {}),
        },
      },
    }),
  );
}

describe('demoStartErrorMessage', () => {
  it('an hourly limit says "this hour" with the minutes left, never "today"', () => {
    const text = demoStartErrorMessage(refusal(429, 1_260, 'DEMO_LIMIT_HOUR'));
    expect(text).toBe(
      'Too many demos were started from your network this hour. Try again in 21 minutes.',
    );
    expect(text).not.toContain('today');
  });

  it('a daily limit says "today" with the hours left', () => {
    expect(demoStartErrorMessage(refusal(429, 5 * 3_600 + 120, 'DEMO_LIMIT_DAY'))).toBe(
      'Too many demos were started from your network today. Try again in about 5 hours.',
    );
  });

  it('the platform-wide daily limit does not blame the visitor’s network', () => {
    const text = demoStartErrorMessage(refusal(429, 7_200, 'DEMO_LIMIT_PLATFORM_DAY'));
    expect(text).toBe('All of today’s live demos have been used. Try again in about 2 hours.');
    expect(text).not.toContain('your network');
  });

  it('open demos and the unnamed request limiter claim no hour or day', () => {
    expect(demoStartErrorMessage(refusal(429, 45, 'DEMO_LIMIT_OPEN'))).toBe(
      'Your network already has live demos open. Finish one of them first. Try again in 45 seconds.',
    );
    const unnamed = demoStartErrorMessage(refusal(429, 30));
    expect(unnamed).toBe('Too many demo requests came from your network. Try again in 30 seconds.');
    expect(unnamed).not.toMatch(/today|hour/);
  });

  it('a full demo pool (503) and other failures keep their own wording', () => {
    expect(demoStartErrorMessage(refusal(503, 600))).toBe(
      'All demo workspaces are in use right now. Try again in 10 minutes.',
    );
    expect(demoStartErrorMessage(refusal(500, null))).toMatch(/^The demo could not start\. /);
  });
});

describe('demoRetryText', () => {
  it('chooses seconds, minutes or hours for the wait', () => {
    expect(demoRetryText(null)).toBe('Try again in a few minutes.');
    expect(demoRetryText(0)).toBe('Try again in 1 second.');
    expect(demoRetryText(89)).toBe('Try again in 89 seconds.');
    expect(demoRetryText(90)).toBe('Try again in 2 minutes.');
    expect(demoRetryText(3_600)).toBe('Try again in 60 minutes.');
    expect(demoRetryText(89 * 60)).toBe('Try again in 89 minutes.');
    expect(demoRetryText(90 * 60)).toBe('Try again in about 2 hours.');
    expect(demoRetryText(86_400)).toBe('Try again in about 24 hours.');
  });
});
