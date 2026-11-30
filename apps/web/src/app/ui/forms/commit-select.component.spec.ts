import { TestBed } from '@angular/core/testing';
import { CommitSelectComponent } from './commit-select.component';

describe('CommitSelectComponent (review H1)', () => {
  function setup() {
    const fixture = TestBed.createComponent(CommitSelectComponent);
    fixture.componentRef.setInput('options', [
      { value: 'open', label: 'Open' },
      { value: 'pending', label: 'Pending' },
      { value: 'closed', label: 'Closed' },
    ]);
    fixture.componentRef.setInput('value', 'open');
    fixture.componentRef.setInput('testId', 'status');
    const commits: string[] = [];
    fixture.componentInstance.commit.subscribe((v) => commits.push(v));
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const select = el.querySelector('select');
    if (!select) throw new Error('no select');
    const key = (k: string): void => {
      select.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
    };
    const change = (value: string): void => {
      select.value = value;
      select.dispatchEvent(new Event('change'));
      fixture.detectChanges();
    };
    return { fixture, el, select, key, change, commits };
  }

  it('arrow navigation only stages; Enter applies once', () => {
    const { el, key, change, commits } = setup();
    key('ArrowDown');
    change('pending');
    key('ArrowDown');
    change('closed');
    expect(commits).toEqual([]);
    expect(el.querySelector('[data-testid="status-apply"]')).not.toBeNull();
    key('Enter');
    expect(commits).toEqual(['closed']);
  });

  it('typeahead stages and Escape reverts to the applied value', () => {
    const { fixture, select, key, change, commits } = setup();
    key('c');
    change('closed');
    key('Escape');
    fixture.detectChanges();
    expect(commits).toEqual([]);
    expect(select.value).toBe('open');
  });

  it('a pointer (or open-listbox) choice applies at once and keeps the DOM on the applied value', () => {
    const { select, change, commits } = setup();
    select.dispatchEvent(new Event('pointerdown'));
    change('pending');
    expect(commits).toEqual(['pending']);
    // The parent has not accepted yet: the DOM shows the applied value until it does.
    expect(select.value).toBe('open');
  });
});
