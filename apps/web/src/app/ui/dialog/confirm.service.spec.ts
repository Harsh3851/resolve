import { TestBed } from '@angular/core/testing';
import { MatDialog } from '@angular/material/dialog';
import { Subject } from 'rxjs';
import { ConfirmService } from './confirm.service';

describe('ConfirmService', () => {
  it('never stacks a second confirmation while one is open', async () => {
    const closed = new Subject<boolean>();
    const open = jasmine.createSpy('open').and.returnValue({ afterClosed: () => closed });
    TestBed.configureTestingModule({ providers: [{ provide: MatDialog, useValue: { open } }] });
    const confirm = TestBed.inject(ConfirmService);

    const first = confirm.ask({ title: 'Delete?', message: 'x', tone: 'danger' });
    const second = await confirm.ask({ title: 'Delete?', message: 'x', tone: 'danger' });
    expect(second).toBeFalse();
    expect(open).toHaveBeenCalledTimes(1);

    closed.next(true);
    closed.complete();
    expect(await first).toBeTrue();
    expect(confirm.isOpen()).toBeFalse();
  });
});
