import { TestBed, fakeAsync, tick } from '@angular/core/testing';
import { NAV_PULSE_MS, NavAlertComponent } from './nav-alert.component';

describe('NavAlertComponent', () => {
  function setup(unread: number, pulse: number) {
    const fixture = TestBed.createComponent(NavAlertComponent);
    fixture.componentRef.setInput('unread', unread);
    fixture.componentRef.setInput('pulse', pulse);
    fixture.detectChanges();
    const dot = () =>
      (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>(
        '[data-testid="nav-alert"]',
      );
    return { fixture, dot };
  }

  it('shows the unread count (99+) with a spoken label, and nothing at zero', () => {
    const { fixture, dot } = setup(0, 0);
    expect(dot()).toBeNull();
    fixture.componentRef.setInput('unread', 140);
    fixture.detectChanges();
    expect(dot()?.textContent).toContain('99+');
    expect(dot()?.textContent).toContain('140 unread notifications');
  });

  it('does not pulse on load (or reload), only when the arrival key changes, for 1.8 s', fakeAsync(() => {
    const { fixture, dot } = setup(2, 5);
    expect(dot()?.classList).not.toContain('pulse');
    fixture.componentRef.setInput('unread', 3);
    fixture.componentRef.setInput('pulse', 6);
    fixture.detectChanges();
    fixture.detectChanges();
    expect(dot()?.classList).toContain('pulse');
    tick(NAV_PULSE_MS);
    fixture.detectChanges();
    expect(dot()?.classList).not.toContain('pulse');
    // Unread changing without an arrival (read elsewhere, a reconcile) never pulses.
    fixture.componentRef.setInput('unread', 1);
    fixture.detectChanges();
    expect(dot()?.classList).not.toContain('pulse');
  }));

  it('is a plain dot on the collapsed rail', () => {
    const { fixture, dot } = setup(4, 0);
    fixture.componentRef.setInput('collapsed', true);
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).classList).toContain('rail');
    expect(dot()?.textContent?.trim()).toBe(', 4 unread notifications');
  });
});
