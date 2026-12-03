import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { provideRouter } from '@angular/router';
import { WEBHOOK_EVENT_TYPES, type WebhookDelivery, type WebhookEndpoint } from '@resolve/shared';
import { AuthService } from '../../../core/identity/auth.service';
import { TEST_WORKSPACE_ID, fakeAuth } from '../../../testing/fake-auth';
import { ConfirmService } from '../../../ui/dialog/confirm.service';
import { canRedeliver, deliveryResult } from './webhook-deliveries.component';
import { WebhooksPageComponent, endpointState, previousSecretActive } from './webhooks.page';

const BASE = `/api/v1/workspaces/${TEST_WORKSPACE_ID}/webhooks`;
const EP_ID = '01JDEMXQ7Z8K9N4R2T6V0W1Y3S';

function endpointFixture(overrides: Partial<WebhookEndpoint> = {}): WebhookEndpoint {
  return {
    id: EP_ID,
    url: 'https://hooks.example.com/resolve',
    description: 'CRM sync',
    events: ['ticket.created', 'ticket.resolved'],
    enabled: true,
    disabledReason: null,
    disabledAt: null,
    consecutiveFailures: 0,
    previousSecretExpiresAt: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

function deliveryFixture(overrides: Partial<WebhookDelivery> = {}): WebhookDelivery {
  return {
    id: '6750a0000000000000000001',
    endpointId: EP_ID,
    eventId: 'evt_1',
    eventType: 'ticket.created',
    status: 'succeeded',
    attempts: 1,
    nextAttemptAt: null,
    lastStatusCode: 204,
    lastError: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

describe('webhook helpers', () => {
  it('describes endpoint states', () => {
    expect(endpointState(endpointFixture()).label).toBe('Active');
    expect(endpointState(endpointFixture({ enabled: false, disabledReason: 'gone' }))).toEqual({
      label: 'Disabled',
      tone: 'danger',
    });
    expect(endpointState(endpointFixture({ enabled: false, disabledReason: 'failing' }))).toEqual({
      label: 'Disabled',
      tone: 'danger',
    });
    expect(endpointState(endpointFixture({ enabled: false, disabledReason: 'manual' })).label).toBe(
      'Disabled',
    );
  });

  it('knows when the previous secret still signs', () => {
    const now = Date.parse('2026-12-01T12:00:00.000Z');
    expect(previousSecretActive(endpointFixture(), now)).toBeFalse();
    expect(
      previousSecretActive(
        endpointFixture({ previousSecretExpiresAt: '2026-12-02T12:00:00.000Z' }),
        now,
      ),
    ).toBeTrue();
  });

  it('summarises a delivery and allows redelivery only for finished events', () => {
    expect(deliveryResult(deliveryFixture())).toBe('HTTP 204');
    expect(
      deliveryResult(deliveryFixture({ lastStatusCode: null, lastError: 'blocked_address' })),
    ).toBe('blocked address');
    expect(canRedeliver(deliveryFixture())).toBeTrue();
    expect(canRedeliver(deliveryFixture({ status: 'pending' }))).toBeFalse();
    expect(canRedeliver(deliveryFixture({ eventType: 'webhook.ping' }))).toBeFalse();
  });
});

describe('WebhooksPageComponent', () => {
  let http: HttpTestingController;
  let fixture: ComponentFixture<WebhooksPageComponent>;
  const el = (): HTMLElement => fixture.nativeElement as HTMLElement;

  async function settle(): Promise<void> {
    await fixture.whenStable();
    fixture.detectChanges();
  }

  async function render(endpoints: WebhookEndpoint[]): Promise<void> {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        provideNoopAnimations(),
        { provide: AuthService, useValue: fakeAuth('admin') },
        { provide: ConfirmService, useValue: { ask: () => Promise.resolve(true) } },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(WebhooksPageComponent);
    fixture.detectChanges();
    http.expectOne(BASE).flush({ endpoints });
    await settle();
  }

  function fillCreate(url: string): void {
    const form = el().querySelector('[data-testid="webhook-create-form"]');
    const input = form?.querySelector<HTMLInputElement>('input[type="url"]');
    if (!input) throw new Error('url input missing');
    input.value = url;
    input.dispatchEvent(new Event('input'));
  }

  it('starts with the add form and an empty state when there are no endpoints', async () => {
    await render([]);
    expect(el().querySelector('[data-testid="webhook-create-form"]')).not.toBeNull();
    expect(el().textContent).toContain('No endpoints yet');
    expect(el().querySelector('[data-testid="webhook-docs"]')?.textContent).toContain(
      'X-Resolve-Event-Id',
    );
  });

  it('offers every event of the shared contract, each with its meaning', async () => {
    await render([]);
    const form = el().querySelector('[data-testid="webhook-create-form"]');
    const ids = Array.from(form?.querySelectorAll('.event-id') ?? []).map((n) => n.textContent);
    expect(ids).toEqual([...WEBHOOK_EVENT_TYPES]);
    expect(form?.querySelectorAll('.event-label').length).toBe(WEBHOOK_EVENT_TYPES.length);
  });

  it('creates an endpoint and shows the signing secret once', async () => {
    await render([]);
    fillCreate('https://hooks.example.com/resolve');
    el()
      .querySelector<HTMLFormElement>('[data-testid="webhook-create-form"]')
      ?.dispatchEvent(new Event('submit'));
    const req = http.expectOne((r) => r.method === 'POST' && r.url === BASE);
    expect(req.request.body).toEqual({
      url: 'https://hooks.example.com/resolve',
      events: ['ticket.created', 'ticket.resolved'],
    });
    req.flush({ endpoint: endpointFixture(), secret: 'whsec_test_secret' });
    await settle();
    expect(el().querySelector('[data-testid="webhook-secret-value"]')?.textContent).toContain(
      'whsec_test_secret',
    );
    expect(el().querySelectorAll('[data-testid="webhook-row"]').length).toBe(1);
  });

  it('puts a refused URL on the field', async () => {
    await render([]);
    fillCreate('https://10.0.0.1/hook');
    el()
      .querySelector<HTMLFormElement>('[data-testid="webhook-create-form"]')
      ?.dispatchEvent(new Event('submit'));
    http
      .expectOne((r) => r.method === 'POST' && r.url === BASE)
      .flush(
        {
          error: {
            code: 'VALIDATION_FAILED',
            message: 'x',
            requestId: 'r',
            details: [{ path: 'body.url', message: 'The address is not a public address' }],
          },
        },
        { status: 400, statusText: 'Bad Request' },
      );
    await settle();
    expect(el().textContent).toContain('The address is not a public address.');
  });

  it('lists endpoints with their state and sends a test ping', async () => {
    await render([endpointFixture()]);
    const row = el().querySelector('[data-testid="webhook-row"]');
    expect(row?.textContent).toContain('hooks.example.com');
    expect(row?.querySelector('[data-testid="webhook-state"]')?.textContent).toContain('Active');
    row?.querySelector<HTMLButtonElement>('[data-testid="webhook-test"]')?.click();
    http.expectOne(`${BASE}/${EP_ID}/test`).flush({
      delivery: {
        ...deliveryFixture({ eventType: 'webhook.ping', lastStatusCode: 200 }),
        request: { url: 'x', headers: {}, body: '{}' },
        log: [],
      },
    });
    await settle();
    expect(el().querySelector('[data-testid="webhook-test-result"]')?.textContent).toContain(
      'delivered: HTTP 200',
    );
  });

  it('explains an endpoint the receiver disabled with 410 Gone', async () => {
    await render([
      endpointFixture({
        enabled: false,
        disabledReason: 'gone',
        disabledAt: '2026-12-01T11:00:00.000Z',
      }),
    ]);
    const callout = el().querySelector('[data-testid="webhook-disabled"]')?.textContent ?? '';
    expect(callout).toContain('410 Gone');
    expect(callout.replace(/\s+/g, ' ')).not.toContain(' .');
    expect(
      el().querySelector<HTMLButtonElement>('[data-testid="webhook-test"]')?.disabled,
    ).toBeTrue();
  });

  it('opens the delivery log of an endpoint', async () => {
    await render([endpointFixture()]);
    el().querySelector<HTMLButtonElement>('[data-testid="webhook-log-toggle"]')?.click();
    fixture.detectChanges();
    http
      .expectOne((r) => r.url === `${BASE}/${EP_ID}/deliveries`)
      .flush({ deliveries: [deliveryFixture()], nextCursor: null });
    await settle();
    const log = el().querySelector('[data-testid="webhook-deliveries"]');
    expect(log?.textContent).toContain('ticket.created');
    expect(log?.textContent).toContain('Delivered');
  });
});
