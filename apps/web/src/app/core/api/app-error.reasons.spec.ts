import { HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { FormControl, FormGroup } from '@angular/forms';
import { applyServerErrors } from '../../ui/forms/server-errors';
import { fieldErrors, toAppError } from './app-error';

describe('AppError reasons and fields', () => {
  const envelope = (status: number, error: Record<string, unknown>, headers?: HttpHeaders) =>
    new HttpErrorResponse({ status, error: { error }, ...(headers ? { headers } : {}) });

  it('prefers the precise reason message over the code message', () => {
    const e = toAppError(envelope(409, { code: 'CONFLICT', message: 'x', reason: 'LAST_OWNER' }));
    expect(e.reason).toBe('LAST_OWNER');
    expect(e.message).toContain('at least one owner');
    expect(
      toAppError(
        envelope(401, { code: 'UNAUTHENTICATED', message: 'x', reason: 'INVALID_CREDENTIALS' }),
      ).message,
    ).toContain('email and password do not match');
  });

  it('falls back to the code message for reasons the UI does not map yet', () => {
    const e = toAppError(envelope(409, { code: 'CONFLICT', message: 'x' }));
    expect(e.reason).toBeNull();
    expect(e.message).toContain('Refresh and try again');
  });

  it('turns Retry-After into a wait hint for rate limits', () => {
    const e = toAppError(
      envelope(
        429,
        { code: 'RATE_LIMITED', message: 'x' },
        new HttpHeaders({ 'Retry-After': '600' }),
      ),
    );
    expect(e.retryAfterSeconds).toBe(600);
    expect(e.message).toContain('10 minutes');
  });

  it('says when to retry a saturated 503', () => {
    const e = toAppError(
      envelope(
        503,
        { code: 'SERVICE_UNAVAILABLE', message: 'x' },
        new HttpHeaders({ 'Retry-After': '5' }),
      ),
    );
    expect(e.message).toContain('busy right now');
    expect(e.retryAfterSeconds).toBe(5);
  });

  it('maps validation details to form fields', () => {
    const e = toAppError(
      envelope(400, {
        code: 'VALIDATION_FAILED',
        message: 'x',
        details: [
          { path: 'body.password', message: 'is too common; choose a less predictable password' },
          { path: 'body.password', message: 'second' },
          { path: 'body.email', message: 'Invalid email address' },
        ],
      }),
    );
    expect(fieldErrors(e)).toEqual({
      password: 'is too common; choose a less predictable password',
      email: 'Invalid email address',
    });
    const form = new FormGroup({ email: new FormControl(''), password: new FormControl('') });
    expect(applyServerErrors(form, e)).toBe('Check the highlighted fields.');
    expect(form.controls.password.errors?.['server']).toBe(
      'Is too common; choose a less predictable password.',
    );
    expect(form.controls.email.touched).toBeTrue();
  });

  it('explains the storage and AI operator refusals in plain words', () => {
    const quota = (reason: string) =>
      toAppError(envelope(413, { code: 'QUOTA_EXCEEDED', message: 'x', reason })).message;
    expect(quota('STORAGE_QUOTA_EXCEEDED')).toContain('This workspace has used all of its storage');
    expect(quota('STORAGE_OWNER_QUOTA_EXCEEDED')).toContain('owner’s account');
    expect(
      toAppError(
        envelope(403, { code: 'FORBIDDEN', message: 'x', reason: 'AI_DISABLED_BY_OPERATOR' }),
      ).message,
    ).toBe('AI features are not available on this deployment.');
  });
});
