import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { type Ticket, type TrashedTicket } from '@resolve/shared';
import { EMPTY, of } from 'rxjs';
import { AuthService } from '../../core/identity/auth.service';
import { ConfirmService } from '../../ui/dialog/confirm.service';
import { ToastService } from '../../ui/toast/toast.service';
import { MembersDirectory } from '../tickets/data/members-directory';
import { TicketTrashApi } from '../tickets/data/trash-api';
import { WorkspaceEvents } from '../../core/realtime/workspace-events';
import { TrashPageComponent } from './trash.page';

const ticket = (n: number): Ticket =>
  ({
    id: `aaaaaaaaaaaaaaaaaaaaaa${String(n).padStart(2, '0')}`,
    number: n,
    subject: `Subject ${String(n)}`,
    customer: { id: 'bbbbbbbbbbbbbbbbbbbbbbbb', email: 'c@example.com', name: 'Casey' },
  }) as Ticket;

const trashed = (n: number, reason: 'deleted' | 'spam' = 'deleted'): TrashedTicket => ({
  ticket: ticket(n),
  deletion: {
    deletedAt: '2026-12-01T10:00:00.000Z',
    deletedBy: '01JDKZ6N0000000000000000AA',
    reason,
    purgeAfter: '2026-12-31T10:00:00.000Z',
  },
});

describe('TrashPageComponent', () => {
  function setup(items: TrashedTicket[]) {
    const purge = jasmine.createSpy('purge').and.returnValue(of(undefined));
    const restore = jasmine.createSpy('restore').and.returnValue(of(ticket(1)));
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        {
          provide: AuthService,
          useValue: {
            activeWorkspace: signal({ id: '01JDKZ6N0000000000000000WS' }),
            user: signal({ id: '01JDKZ6N0000000000000000AA' }),
          },
        },
        {
          provide: TicketTrashApi,
          useValue: {
            list: () => of({ tickets: items, nextCursor: null }),
            purge,
            restore,
          },
        },
        { provide: WorkspaceEvents, useValue: { events: () => EMPTY } },
        {
          provide: MembersDirectory,
          useValue: { load: () => Promise.resolve(), name: () => 'Someone' },
        },
        { provide: ConfirmService, useValue: { ask: () => Promise.resolve(true) } },
        {
          provide: ToastService,
          useValue: { success: jasmine.createSpy(), error: jasmine.createSpy() },
        },
      ],
    });
    const fixture = TestBed.createComponent(TrashPageComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    return { fixture, el, purge, restore };
  }

  it('lists deleted tickets with the spam label and who deleted them', async () => {
    const { fixture, el } = setup([trashed(4, 'spam'), trashed(5)]);
    await fixture.whenStable();
    fixture.detectChanges();
    const rows = el.querySelectorAll('[data-testid="trash-row"]');
    expect(rows.length).toBe(2);
    expect(rows[0]?.textContent).toContain('#4');
    expect(rows[0]?.textContent).toContain('Spam');
    expect(rows[0]?.textContent).toContain('by you');
    expect(rows[1]?.textContent).not.toContain('Spam');
  });

  it('shows the empty state when the trash is empty', async () => {
    const { fixture, el } = setup([]);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="trash-empty"]')).not.toBeNull();
  });

  it('erases only after the exact ticket number is typed', async () => {
    const { fixture, el, purge } = setup([trashed(42)]);
    await fixture.whenStable();
    fixture.detectChanges();
    el.querySelector<HTMLButtonElement>('[data-testid="trash-purge"]')?.click();
    fixture.detectChanges();
    const input = el.querySelector<HTMLInputElement>('[data-testid="trash-purge-input"]');
    const confirm = el.querySelector<HTMLButtonElement>('[data-testid="trash-purge-confirm"]');
    expect(confirm?.disabled).toBeTrue();
    if (!input) throw new Error('missing input');
    input.value = '41';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(confirm?.disabled).toBeTrue();
    input.value = '42';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(confirm?.disabled).toBeFalse();
    el.querySelector('form')?.dispatchEvent(new Event('submit'));
    await fixture.whenStable();
    fixture.detectChanges();
    expect(purge).toHaveBeenCalledOnceWith('01JDKZ6N0000000000000000WS', ticket(42).id, 42);
    expect(el.querySelectorAll('[data-testid="trash-row"]').length).toBe(0);
  });

  it('restores a ticket and removes it from the list', async () => {
    const { fixture, el, restore } = setup([trashed(1)]);
    await fixture.whenStable();
    fixture.detectChanges();
    el.querySelector<HTMLButtonElement>('[data-testid="trash-restore"]')?.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(restore).toHaveBeenCalledOnceWith('01JDKZ6N0000000000000000WS', ticket(1).id);
    expect(el.querySelectorAll('[data-testid="trash-row"]').length).toBe(0);
  });
});
