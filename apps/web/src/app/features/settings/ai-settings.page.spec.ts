import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { provideRouter } from '@angular/router';
import { type AiSettings } from '@resolve/shared';
import { AuthService } from '../../core/identity/auth.service';
import { TEST_WORKSPACE_ID, fakeAuth } from '../../testing/fake-auth';
import { AiSettingsPageComponent } from './ai-settings.page';

export function aiSettingsFixture(overrides: Partial<AiSettings> = {}): AiSettings {
  return {
    enabled: false,
    operatorAllowed: true,
    consent: null,
    currentConsentVersion: '2026-11',
    providers: ['groq'],
    geminiOptIn: false,
    workersAiOptIn: false,
    providerConsents: [],
    autoTriage: true,
    draftsEnabled: true,
    toolsEnabled: false,
    piiRedaction: true,
    logRetentionDays: 30,
    categories: [],
    priorityRubric: null,
    linkDomains: [],
    workspaceDomains: [],
    usage: {
      day: '2026-12-01',
      used: 0,
      dailyQuota: 200,
      tokensIn: 0,
      tokensOut: 0,
      widgetUsed: 0,
      widgetDailyQuota: 100,
    },
    configuredProviders: ['groq'],
    updatedAt: null,
    ...overrides,
  };
}

describe('AiSettingsPageComponent', () => {
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        provideNoopAnimations(),
        { provide: AuthService, useValue: fakeAuth('admin') },
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });

  async function render(settings: AiSettings): Promise<HTMLElement> {
    const fixture = TestBed.createComponent(AiSettingsPageComponent);
    fixture.detectChanges();
    http.expectOne(`/api/v1/workspaces/${TEST_WORKSPACE_ID}/ai/settings`).flush(settings);
    await fixture.whenStable();
    for (const req of http.match(() => true)) req.flush({ tools: [], members: [] });
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('shows the deployment-wide off state instead of the consent form', async () => {
    const el = await render(
      aiSettingsFixture({
        operatorAllowed: false,
        consent: { by: null, at: '2026-11-20T10:00:00.000Z', version: '2026-11' },
      }),
    );
    const state = el.querySelector('[data-testid="ai-operator-off"]');
    expect(state?.textContent).toContain('AI features are not available on this deployment');
    expect(state?.textContent).toContain('earlier AI consent');
    expect(el.querySelector<HTMLButtonElement>('[data-testid="ai-enable"]')?.disabled).toBeTrue();
    expect(el.querySelector('[data-testid="ai-consent-check"]')).toBeNull();
    // Masking and providers stay editable: the API still accepts them.
    const redaction = el.querySelector<HTMLInputElement>('[data-testid="ai-redaction"]');
    expect(redaction).not.toBeNull();
    expect(redaction?.disabled).toBeFalse();
    expect(el.querySelector('[data-testid="ai-provider-groq"]')).not.toBeNull();
  });

  it('puts the masking checkbox back when the save is refused', async () => {
    const el = await render(aiSettingsFixture({ piiRedaction: false }));
    const box = el.querySelector<HTMLInputElement>('[data-testid="ai-redaction"]');
    if (!box) throw new Error('redaction toggle missing');
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    http
      .expectOne((r) => r.method === 'PATCH')
      .flush(
        { error: { code: 'INTERNAL', message: 'Boom' } },
        { status: 500, statusText: 'Error' },
      );
    await new Promise((resolve) => setTimeout(resolve));
    expect(box.checked).toBeFalse();
  });

  it('offers the consent form when the deployment allows AI', async () => {
    const el = await render(aiSettingsFixture());
    expect(el.querySelector('[data-testid="ai-operator-off"]')).toBeNull();
    expect(el.querySelector('[data-testid="ai-consent-check"]')).not.toBeNull();
  });
});
