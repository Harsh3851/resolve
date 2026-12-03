import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { provideRouter } from '@angular/router';
import { type AnalyticsDay, type AnalyticsSummary, type Role } from '@resolve/shared';
import { AuthService } from '../../core/identity/auth.service';
import { TEST_WORKSPACE_ID, fakeAuth } from '../../testing/fake-auth';
import { AnalyticsPageComponent } from './analytics.page';

const BASE = `/api/v1/workspaces/${TEST_WORKSPACE_ID}/analytics`;

function summaryFixture(overrides: Partial<AnalyticsSummary> = {}): AnalyticsSummary {
  return {
    from: '2026-11-02',
    to: '2026-12-01',
    timezone: 'Asia/Kolkata',
    created: 12,
    createdByChannel: { email: 8, widget: 4 },
    createdByPriority: { normal: 9, high: 3 },
    resolution: { count: 10, meanSec: 7200, medianSec: 5400, p90Sec: 14400 },
    firstResponse: { count: 11, meanSec: 900, medianSec: 600, p90Sec: 1800 },
    backlogEnd: 2,
    slaAttainment: { firstResponse: 0.9, resolution: 0.8, breaches: 3 },
    aiHandledShare: 0.25,
    triageOverrideRate: 0.1,
    drafts: { accepted: 5, edited: 3, rejected: 2, meanEditRatio: 0.2 },
    csat: { responses: 4, average: 4.5, distribution: [0, 0, 0, 2, 2] },
    aiChat: {
      started: 0,
      answeredTurns: 0,
      resolved: { confirmed: 0, assumed: 0 },
      reopenedAfterAi: 0,
      handedOver: { total: 0, byReason: {} },
      handoverByGate: {},
      feedback: { helpful: 0, notHelpful: 0 },
      answerLatency: { count: 0, meanSec: null, medianSec: null, p90Sec: null },
      resolutionRateConfirmed: null,
      resolutionRateAssumed: null,
      handoverRate: null,
      helpfulness: null,
    },
    ...overrides,
  };
}

const stats = { count: 0, meanSec: null, medianSec: null, p90Sec: null };
const DAY: AnalyticsDay = {
  day: '2026-12-01',
  timezone: 'Asia/Kolkata',
  created: { total: 3, byChannel: { email: 2, widget: 1 }, byPriority: {}, byHour: [] },
  resolution: stats,
  firstResponse: stats,
  backlogEnd: { total: 1, byPriority: {} },
  sla: { firstResponse: { met: 1, breached: 0 }, resolution: { met: 0, breached: 0 } },
  ai: {
    resolved: 0,
    aiHandled: 0,
    triaged: 0,
    overridden: 0,
    drafts: { accepted: 0, edited: 0, rejected: 0, meanEditRatio: null },
  },
  csat: { responses: 0, average: null, distribution: [0, 0, 0, 0, 0] },
  aiChat: {
    started: 0,
    answeredTurns: 0,
    resolved: { confirmed: 0, assumed: 0 },
    reopenedAfterAi: 0,
    handedOver: { total: 0, byReason: {} },
    handoverByGate: {},
    feedback: { helpful: 0, notHelpful: 0 },
    answerLatency: { count: 0, meanSec: null, medianSec: null, p90Sec: null },
  },
  computedAt: '2026-12-01T10:00:00.000Z',
};

describe('AnalyticsPageComponent', () => {
  let http: HttpTestingController;
  let fixture: ComponentFixture<AnalyticsPageComponent>;
  const el = (): HTMLElement => fixture.nativeElement as HTMLElement;

  async function settle(): Promise<void> {
    for (let i = 0; i < 3; i++) {
      await fixture.whenStable();
      fixture.detectChanges();
    }
  }

  async function render(
    role: Role,
    summary: AnalyticsSummary | 'error',
    days: AnalyticsDay[] = [DAY],
  ): Promise<void> {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        provideNoopAnimations(),
        { provide: AuthService, useValue: fakeAuth(role) },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(AnalyticsPageComponent);
    fixture.detectChanges();
    http.expectOne(`${BASE}/settings`).flush({ timezone: 'Asia/Kolkata', csatEnabled: true });
    await settle();
    const sum = http.expectOne((r) => r.url === `${BASE}/summary`);
    expect(sum.request.params.get('from')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    if (summary === 'error') {
      sum.flush(
        { error: { code: 'INTERNAL', message: 'x', requestId: 'r' } },
        { status: 500, statusText: 'Server Error' },
      );
    } else {
      sum.flush(summary);
    }
    for (const r of http.match((r) => r.url === `${BASE}/days`)) {
      r.flush({ days, nextCursor: null });
    }
    await settle();
  }

  it('shows the KPIs and charts from the reporting API', async () => {
    await render('viewer', summaryFixture());
    const kpis = el().querySelector('[data-testid="analytics-kpis"]')?.textContent ?? '';
    expect(kpis).toContain('12');
    expect(kpis).toContain('10m');
    expect(kpis).toContain('90%');
    expect(kpis).toContain('4.5 / 5');
    expect(el().querySelector('[data-testid="analytics-volume"]')?.textContent).toContain(
      'Email 8',
    );
    expect(el().querySelector('[data-testid="analytics-drafts"]')?.textContent).toContain(
      'Sent as written',
    );
    expect(el().querySelector('[data-testid="analytics-range-text"]')?.textContent).toContain(
      'Asia/Kolkata',
    );
    expect(el().textContent).not.toContain('Not connected yet');
  });

  it('hides the reporting settings from viewers and shows them to admins', async () => {
    await render('viewer', summaryFixture());
    expect(el().querySelector('[data-testid="analytics-settings"]')).toBeNull();
    TestBed.resetTestingModule();
    await render('admin', summaryFixture());
    expect(el().querySelector('[data-testid="analytics-settings"]')).not.toBeNull();
    expect(
      el().querySelector<HTMLInputElement>('[data-testid="analytics-csat-toggle"]')?.checked,
    ).toBeTrue();
  });

  it('saves the CSAT setting', async () => {
    await render('admin', summaryFixture());
    const box = el().querySelector<HTMLInputElement>('[data-testid="analytics-csat-toggle"]');
    if (!box) throw new Error('toggle missing');
    box.checked = false;
    box.dispatchEvent(new Event('change'));
    const req = http.expectOne((r) => r.method === 'PATCH' && r.url === `${BASE}/settings`);
    expect(req.request.body).toEqual({ csatEnabled: false });
    req.flush({ timezone: 'Asia/Kolkata', csatEnabled: false });
    // (The success toast runs a dismiss timer, so no whenStable here.)
  });

  it('puts the CSAT checkbox back when the save is refused', async () => {
    await render('admin', summaryFixture());
    const box = el().querySelector<HTMLInputElement>('[data-testid="analytics-csat-toggle"]');
    if (!box) throw new Error('toggle missing');
    box.checked = false;
    box.dispatchEvent(new Event('change'));
    http
      .expectOne((r) => r.method === 'PATCH' && r.url === `${BASE}/settings`)
      .flush(
        { error: { code: 'INTERNAL', message: 'Boom' } },
        { status: 500, statusText: 'Error' },
      );
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
    expect(box.checked).toBeTrue();
    expect(box.disabled).toBeFalse();
  });

  it('says when a range has no activity', async () => {
    await render(
      'agent',
      summaryFixture({
        created: 0,
        createdByChannel: {},
        createdByPriority: {},
        drafts: { accepted: 0, edited: 0, rejected: 0, meanEditRatio: null },
      }),
      [],
    );
    expect(el().querySelector('[data-testid="analytics-empty"]')?.textContent).toContain(
      'No activity in this range',
    );
  });

  it('offers a retry when the API fails', async () => {
    await render('viewer', 'error');
    expect(el().querySelector('rs-error-state')).not.toBeNull();
  });
});
