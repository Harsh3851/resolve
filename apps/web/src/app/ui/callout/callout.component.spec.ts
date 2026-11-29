import { LiveAnnouncer } from '@angular/cdk/a11y';
import { ChangeDetectionStrategy, Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { CalloutComponent } from './callout.component';

@Component({
  imports: [CalloutComponent],
  template: `
    <rs-callout tone="info" heading="Saved" [live]="true">Changes are stored.</rs-callout>
    <rs-callout tone="danger" heading="Failed" [live]="true">Try again.</rs-callout>
    <rs-callout tone="warning" heading="Quiet">Not announced.</rs-callout>
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
class HostComponent {}

describe('CalloutComponent', () => {
  it('announces live callouts through the shared live region with the right politeness', async () => {
    const announce = jasmine.createSpy('announce').and.resolveTo();
    TestBed.configureTestingModule({
      providers: [{ provide: LiveAnnouncer, useValue: { announce } }],
    });
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(announce).toHaveBeenCalledWith('Saved Changes are stored.', 'polite');
    expect(announce).toHaveBeenCalledWith('Failed Try again.', 'assertive');
    expect(announce).toHaveBeenCalledTimes(2);
    // The callouts themselves are not live regions (they are inserted already filled).
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[role="status"], [role="alert"]'),
    ).toBeNull();
  });
});
