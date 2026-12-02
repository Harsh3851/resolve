import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { type WorkspaceStorage } from '@resolve/shared';
import { TEST_WORKSPACE_ID } from '../../testing/fake-auth';
import { WorkspaceStorageComponent, meterTone, usedPercent } from './workspace-storage.component';

const MB = 1024 * 1024;
const URL = `/api/v1/workspaces/${TEST_WORKSPACE_ID}/storage`;

function storage(overrides: Partial<WorkspaceStorage> = {}): WorkspaceStorage {
  return {
    workspace: { usedBytes: 5 * MB, quotaBytes: 25 * MB, tier: 'verified' },
    owner: { usedBytes: 12 * MB, quotaBytes: 50 * MB, workspaces: 3 },
    availableBytes: 20 * MB,
    platform: { state: 'normal', writesAllowed: true },
    reconciledAt: '2026-12-01T02:00:00.000Z',
    ...overrides,
  };
}

describe('storage helpers', () => {
  it('computes the used share and its tone', () => {
    expect(usedPercent(5, 25)).toBe(20);
    expect(usedPercent(30, 25)).toBe(100);
    expect(usedPercent(0, 0)).toBe(100);
    expect(meterTone(79)).toBe('ok');
    expect(meterTone(80)).toBe('warn');
    expect(meterTone(100)).toBe('full');
  });
});

describe('WorkspaceStorageComponent', () => {
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    http = TestBed.inject(HttpTestingController);
  });

  async function render(
    respond: (req: ReturnType<HttpTestingController['expectOne']>) => void,
  ): Promise<HTMLElement> {
    const fixture = TestBed.createComponent(WorkspaceStorageComponent);
    fixture.componentRef.setInput('workspaceId', TEST_WORKSPACE_ID);
    fixture.detectChanges();
    respond(http.expectOne(URL));
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('shows the workspace and owner meters, what is left and the platform state', async () => {
    const el = await render((r) => {
      r.flush(storage());
    });
    expect(el.querySelector('[data-testid="storage-workspace"]')?.textContent).toContain(
      '5.0 MB of 25.0 MB · 20%',
    );
    expect(el.querySelector('[data-testid="storage-owner"]')?.textContent).toContain('24%');
    expect(el.querySelector('[data-testid="storage-available"]')?.textContent).toContain('20.0 MB');
    expect(el.querySelector('[data-testid="storage-platform"]')?.textContent).toContain('Normal');
    expect(el.querySelectorAll('[role="meter"]').length).toBe(2);
  });

  it('hides the owner aggregate from admins and co-owners', async () => {
    const el = await render((r) => {
      r.flush(storage({ owner: null }));
    });
    expect(el.querySelector('[data-testid="storage-owner"]')).toBeNull();
    expect(el.querySelectorAll('[role="meter"]').length).toBe(1);
  });

  it('explains a platform that refuses writes', async () => {
    const el = await render((r) => {
      r.flush(
        storage({
          workspace: { usedBytes: MB, quotaBytes: 2 * MB, tier: 'unverified' },
          availableBytes: 0,
          platform: { state: 'restricted', writesAllowed: false },
        }),
      );
    });
    const blocked = el.querySelector('[data-testid="storage-blocked"]');
    expect(blocked?.textContent).toContain('cannot be stored');
    expect(blocked?.textContent).toContain('Confirm the owner’s email');
  });

  it('says the allowance is used up', async () => {
    const el = await render((r) => {
      r.flush(
        storage({
          workspace: { usedBytes: 25 * MB, quotaBytes: 25 * MB, tier: 'verified' },
          availableBytes: 0,
        }),
      );
    });
    expect(el.querySelector('[data-testid="storage-full"]')).not.toBeNull();
  });

  it('shows a neutral state when storage accounting is off (503)', async () => {
    const el = await render((r) => {
      r.flush(
        { error: { code: 'SERVICE_UNAVAILABLE', message: 'x', requestId: 'r' } },
        { status: 503, statusText: 'Service Unavailable' },
      );
    });
    expect(el.querySelector('[data-testid="storage-unavailable"]')).not.toBeNull();
    expect(el.querySelector('rs-error-state')).toBeNull();
  });

  it('offers a retry on other failures', async () => {
    const el = await render((r) => {
      r.flush(
        { error: { code: 'INTERNAL', message: 'x', requestId: 'r' } },
        { status: 500, statusText: 'Server Error' },
      );
    });
    expect(el.querySelector('rs-error-state')).not.toBeNull();
  });
});
