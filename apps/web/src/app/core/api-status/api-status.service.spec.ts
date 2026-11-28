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

  it('is offline when the payload fails schema validation', () => {
    service.refresh();
    http.expectOne('/health').flush({ status: 'ok' });
    expect(service.status().state).toBe('offline');
  });

  it('is offline on HTTP or network errors', () => {
    service.refresh();
    http.expectOne('/health').flush('bad gateway', { status: 502, statusText: 'Bad Gateway' });
    expect(service.status().state).toBe('offline');
  });
});
