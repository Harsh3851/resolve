import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ApiStatusService } from './api-status.service';

describe('ApiStatusService', () => {
  let service: ApiStatusService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(ApiStatusService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    http.verify();
  });

  it('is online for a schema-valid health payload', () => {
    service.refresh();
    expect(service.status().state).toBe('checking');
    http.expectOne('/health').flush({
      status: 'ok',
      service: 'resolve-api',
      version: '0.1.0',
      uptimeSeconds: 1,
      time: new Date().toISOString(),
    });
    expect(service.status().state).toBe('online');
  });

  it('is offline with an invalid-response error when the payload fails validation', () => {
    service.refresh();
    http.expectOne('/health').flush({ status: 'ok' });
    const s = service.status();
    expect(s.state).toBe('offline');
    if (s.state === 'offline') expect(s.error.kind).toBe('invalid-response');
  });

  it('cancels an in-flight check when refreshed again', () => {
    service.refresh();
    const first = http.expectOne('/health');
    service.refresh();
    expect(first.cancelled).toBeTrue();
    http.expectOne('/health').flush({
      status: 'ok',
      service: 'resolve-api',
      version: '2.0.0',
      uptimeSeconds: 1,
      time: new Date().toISOString(),
    });
    expect(service.status().state).toBe('online');
  });

  it('reports a proxy 502 as unreachable', () => {
    service.refresh();
    http.expectOne('/health').flush('bad gateway', { status: 502, statusText: 'Bad Gateway' });
    const s = service.status();
    expect(s.state).toBe('offline');
    if (s.state === 'offline') expect(s.error.kind).toBe('unreachable');
  });

  it('keeps the request id from a 503 error envelope', () => {
    service.refresh();
    http
      .expectOne('/health')
      .flush(
        { error: { code: 'SERVICE_UNAVAILABLE', message: 'draining', requestId: 'req-42' } },
        { status: 503, statusText: 'Service Unavailable' },
      );
    const s = service.status();
    expect(s.state).toBe('offline');
    if (s.state === 'offline') {
      expect(s.error.kind).toBe('server');
      expect(s.error.requestId).toBe('req-42');
      expect(s.error.message).not.toContain('draining');
    }
  });
});
