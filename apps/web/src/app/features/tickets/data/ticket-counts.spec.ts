import { TestBed, discardPeriodicTasks, fakeAsync, tick } from '@angular/core/testing';
import { type TicketCountsResponse } from '@resolve/shared';
import { of } from 'rxjs';
import { TicketApi } from './ticket-api';
import { TicketCounts } from './ticket-counts';

const WS = '01JDQZ0000000000000000000W';

function counts(views: Record<string, number>): TicketCountsResponse {
  return {
    status: { open: 3, pending: 0, resolved: 0, closed: 0 },
    mine: 0,
    unassigned: 3,
    ai: { active: 0, handedOver: 0 },
    views,
    countedAt: '2026-12-02T10:00:00.000Z',
  };
}

describe('TicketCounts', () => {
  let responses: TicketCountsResponse[];
  let calls: number;

  beforeEach(() => {
    calls = 0;
    responses = [];
    TestBed.configureTestingModule({
      providers: [
        {
          provide: TicketApi,
          useValue: {
            counts: () => {
              calls++;
              return of(responses.shift() ?? counts({}));
            },
          },
        },
      ],
    });
  });

  it('keeps a refresh asked for before start: the first answer may be the cached one', fakeAsync(() => {
    const service = TestBed.inject(TicketCounts);
    // After a reload the inbox loads its views first and asks for a refetch (a saved view is
    // missing from the counts); the shell starts the service afterwards. The first response is
    // the browser's cached copy from before the reload, without the new view.
    service.schedule();
    responses = [counts({}), counts({ v1: 3 })];
    service.start(WS);
    tick();
    expect(calls).toBe(1);
    expect(service.counts()?.views).toEqual({});

    tick(6_000);
    expect(calls).toBe(2);
    expect(service.counts()?.views).toEqual({ v1: 3 });
    service.stop();
    discardPeriodicTasks();
  }));

  it('refreshes once on start when nothing was asked for, then only on the poll', fakeAsync(() => {
    const service = TestBed.inject(TicketCounts);
    service.start(WS);
    tick(6_000);
    expect(calls).toBe(1);
    tick(54_000);
    expect(calls).toBe(2);
    service.stop();
    discardPeriodicTasks();
  }));
});
