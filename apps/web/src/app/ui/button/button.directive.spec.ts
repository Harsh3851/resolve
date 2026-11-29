import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { ButtonDirective } from './button.directive';

@Component({
  imports: [ButtonDirective],
  template: `<button
    type="button"
    rsButton
    [loading]="loading()"
    [disabled]="disabled()"
    (click)="clicks = clicks + 1"
  >
    Save
  </button>`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
class HostComponent {
  readonly loading = signal(false);
  readonly disabled = signal(false);
  clicks = 0;
}

describe('ButtonDirective', () => {
  let fixture: ComponentFixture<HostComponent>;
  let button: HTMLButtonElement;

  beforeEach(() => {
    fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    const found = (fixture.nativeElement as HTMLElement).querySelector('button');
    if (!found) throw new Error('button not rendered');
    button = found;
    document.body.appendChild(fixture.nativeElement as HTMLElement);
  });

  afterEach(() => {
    (fixture.nativeElement as HTMLElement).remove();
  });

  it('keeps focus while loading, exposes busy + aria-disabled and blocks clicks', () => {
    button.focus();
    fixture.componentInstance.loading.set(true);
    fixture.detectChanges();
    expect(document.activeElement).toBe(button);
    expect(button.disabled).toBeFalse();
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.getAttribute('aria-disabled')).toBe('true');
    button.click();
    expect(fixture.componentInstance.clicks).toBe(0);

    fixture.componentInstance.loading.set(false);
    fixture.detectChanges();
    button.click();
    expect(fixture.componentInstance.clicks).toBe(1);
    expect(button.getAttribute('aria-disabled')).toBeNull();
  });

  it('uses the native disabled attribute for the disabled input', () => {
    fixture.componentInstance.disabled.set(true);
    fixture.detectChanges();
    expect(button.disabled).toBeTrue();
  });
});
