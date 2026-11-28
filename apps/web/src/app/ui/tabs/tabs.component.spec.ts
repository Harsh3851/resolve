import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { TabComponent, TabsComponent } from './tabs.component';

@Component({
  imports: [TabsComponent, TabComponent],
  template: `
    <rs-tabs label="Sections" [(selected)]="selected">
      <rs-tab id="a" label="Alpha">Panel A</rs-tab>
      <rs-tab id="b" label="Beta" [disabled]="true">Panel B</rs-tab>
      <rs-tab id="c" label="Gamma">Panel C</rs-tab>
    </rs-tabs>
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
class HostComponent {
  readonly selected = signal<string | null>(null);
}

describe('TabsComponent', () => {
  let fixture: ComponentFixture<HostComponent>;
  let el: HTMLElement;

  beforeEach(() => {
    fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    el = fixture.nativeElement as HTMLElement;
  });

  const tabs = (): HTMLButtonElement[] => Array.from(el.querySelectorAll('[role="tab"]'));
  const visiblePanel = (): string =>
    Array.from(el.querySelectorAll<HTMLElement>('[role="tabpanel"]'))
      .find((p) => !p.hidden)
      ?.textContent?.trim() ?? '';

  it('selects the first enabled tab and wires ARIA relationships', () => {
    const [first] = tabs();
    expect(first?.getAttribute('aria-selected')).toBe('true');
    expect(first?.tabIndex).toBe(0);
    const panel = el.querySelector(`#${first?.getAttribute('aria-controls') ?? ''}`);
    expect(panel?.getAttribute('aria-labelledby')).toBe(first?.id ?? '');
    expect(visiblePanel()).toBe('Panel A');
  });

  it('arrow keys skip disabled tabs, wrap, and update the two-way binding', () => {
    tabs()[0]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    fixture.detectChanges();
    expect(fixture.componentInstance.selected()).toBe('c');
    expect(visiblePanel()).toBe('Panel C');
    expect(document.activeElement).toBe(tabs()[2] ?? null);

    tabs()[2]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    fixture.detectChanges();
    expect(fixture.componentInstance.selected()).toBe('a');
  });
});
