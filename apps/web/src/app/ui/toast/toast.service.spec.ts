import { TestBed, fakeAsync, tick } from '@angular/core/testing';
import { MAX_VISIBLE_TOASTS, ToastService } from './toast.service';

describe('ToastService', () => {
  let service: ToastService;

  beforeEach(() => {
    service = TestBed.inject(ToastService);
  });

  afterEach(() => {
    service.clear();
  });

  it('auto-dismisses after the default duration', fakeAsync(() => {
    service.success('Saved');
    expect(service.toasts().length).toBe(1);
    tick(4999);
    expect(service.toasts().length).toBe(1);
    tick(1);
    expect(service.toasts().length).toBe(0);
  }));

  it('keeps error toasts longer and toasts with actions until dismissed', fakeAsync(() => {
    service.error('Could not save');
    const withAction = service.show('Archived', {
      action: { label: 'Undo', run: () => undefined },
    });
    tick(5000);
    expect(service.toasts().length).toBe(2);
    tick(3000);
    expect(service.toasts().map((t) => t.id)).toEqual([withAction]);
    service.dismiss(withAction);
    expect(service.toasts().length).toBe(0);
  }));

  it('pauses and resumes the timer with the remaining time', fakeAsync(() => {
    const id = service.info('Heads up', { duration: 1000 });
    tick(600);
    service.pause(id);
    tick(5000);
    expect(service.toasts().length).toBe(1);
    service.resume(id);
    tick(399);
    expect(service.toasts().length).toBe(1);
    tick(1);
    expect(service.toasts().length).toBe(0);
  }));

  it('evicts auto-dismissing toasts before a persistent one with an action', fakeAsync(() => {
    service.show('Archived', { action: { label: 'Undo', run: () => undefined } });
    service.info('One');
    service.info('Two');
    service.info('Three');
    expect(service.toasts().map((t) => t.title)).toEqual(['Archived', 'Two', 'Three']);
  }));

  it(`shows at most ${MAX_VISIBLE_TOASTS} toasts, dropping the oldest`, fakeAsync(() => {
    for (let i = 1; i <= MAX_VISIBLE_TOASTS + 2; i++)
      service.show(`Toast ${i}`, { duration: null });
    expect(service.toasts().map((t) => t.title)).toEqual(['Toast 3', 'Toast 4', 'Toast 5']);
  }));
});
