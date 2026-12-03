import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { type AnalyticsSummary } from '@resolve/shared';
import { of, throwError } from 'rxjs';
import { AuthService } from '../../core/identity/auth.service';
import { TEST_WORKSPACE_ID, fakeAuth } from '../../testing/fake-auth';
import { AiChatAnalyticsApi } from './ai-chat-analytics';
import { AiChatAnalyticsCardComponent } from './ai-chat-analytics-card.component';

/* The card on its own (no summary passed in) loads the range itself and can retry. */

const aiChat: AnalyticsSummary['aiChat'] = {
  started: 4,
  answeredTurns: 5,
  resolved: { confirmed: 2, assumed: 1 },
  reopenedAfterAi: 0,
  handedOver: { total: 1, byReason: { max_turns: 1 } },
  handoverByGate: { rules: 1 },
  feedback: { helpful: 2, notHelpful: 0 },
  answerLatency: { count: 5, meanSec: 2, medianSec: 2, p90Sec: 3 },
  resolutionRateConfirmed: 0.5,
  resolutionRateAssumed: 0.25,
  handoverRate: 0.25,
  helpfulness: 1,
};

describe('AiChatAnalyticsCardComponent on its own', () => {
  it('shows a load error with Try again, then the figures', async () => {
    let fail = true;
    let calls = 0;
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: AuthService, useValue: fakeAuth('viewer') },
        {
          provide: AiChatAnalyticsApi,
          useValue: {
            summary: (ws: string) => {
              calls += 1;
              expect(ws).toBe(TEST_WORKSPACE_ID);
              return fail
                ? throwError(() => new Error('Network down'))
                : of({ aiChat } as AnalyticsSummary);
            },
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(AiChatAnalyticsCardComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('rs-callout')?.textContent).toContain(
      'AI chat figures could not be loaded',
    );
    expect(el.querySelector('.panel-head .muted')?.textContent).toBe('Last 30 days');
    fail = false;
    el.querySelector<HTMLButtonElement>('rs-callout button')?.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(calls).toBe(2);
    expect(el.querySelector('rs-callout')).toBeNull();
    expect(el.querySelector('[data-testid="ai-rate-confirmed"]')?.textContent?.trim()).toBe('50%');
  });
});
