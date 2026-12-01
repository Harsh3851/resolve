import { TestBed } from '@angular/core/testing';
import { SlaBadgeComponent, slaBadgeText } from './state-badges.component';

describe('slaBadgeText', () => {
  it('drops a detail that only repeats the state', () => {
    expect(slaBadgeText('Breached', 'breached')).toBe('Breached');
    expect(slaBadgeText('Met', 'met')).toBe('Met');
    expect(slaBadgeText('Met', '  ')).toBe('Met');
    expect(slaBadgeText('Met', undefined)).toBe('Met');
  });

  it('keeps a real detail', () => {
    expect(slaBadgeText('At risk', '12m left')).toBe('At risk · 12m left');
    expect(slaBadgeText('Breached', 'overdue 4m')).toBe('Breached · overdue 4m');
  });
});

describe('SlaBadgeComponent', () => {
  it('renders a recorded breach once', () => {
    const fixture = TestBed.createComponent(SlaBadgeComponent);
    fixture.componentRef.setInput('value', 'breached');
    fixture.componentRef.setInput('due', 'breached');
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent?.replace(/\s+/g, ' ').trim();
    expect(text).toBe('Breached');
  });
});
