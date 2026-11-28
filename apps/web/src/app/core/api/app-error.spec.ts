import { HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { AppErrorException, toAppError } from './app-error';

describe('toAppError', () => {
  it('maps a validation envelope to a client error with details and request id', () => {
    const err = new HttpErrorResponse({
      status: 400,
      error: {
        error: {
          code: 'VALIDATION_FAILED',
          message: 'body.email: Invalid email',
          requestId: 'req-1',
          details: [{ path: 'email', message: 'Invalid email' }],
        },
      },
    });
    const e = toAppError(err);
    expect(e.kind).toBe('client');
    expect(e.code).toBe('VALIDATION_FAILED');
    expect(e.requestId).toBe('req-1');
    expect(e.details).toEqual([{ path: 'email', message: 'Invalid email' }]);
    expect(e.message).toBe('Some fields need attention.');
  });

  it('never surfaces the raw server message for 5xx', () => {
    const err = new HttpErrorResponse({
      status: 500,
      error: { error: { code: 'INTERNAL', message: 'TypeError at db.ts:12', requestId: 'r' } },
    });
    const e = toAppError(err);
    expect(e.kind).toBe('server');
    expect(e.message).not.toContain('TypeError');
  });

  it('falls back to the X-Request-Id header when the body has no envelope', () => {
    const err = new HttpErrorResponse({
      status: 500,
      error: '<html>oops</html>',
      headers: new HttpHeaders({ 'X-Request-Id': 'hdr-9' }),
    });
    const e = toAppError(err);
    expect(e.kind).toBe('server');
    expect(e.code).toBeNull();
    expect(e.requestId).toBe('hdr-9');
  });

  it('distinguishes offline from unreachable on status 0', () => {
    const err = new HttpErrorResponse({ status: 0 });
    expect(toAppError(err, false).kind).toBe('offline');
    expect(toAppError(err, true).kind).toBe('unreachable');
  });

  it('treats anything else as an invalid response and unwraps AppErrorException', () => {
    const e = toAppError(new Error('zod failure'));
    expect(e.kind).toBe('invalid-response');
    expect(toAppError(new AppErrorException(e))).toBe(e);
  });
});
