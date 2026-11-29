import { DialogRef } from '@angular/cdk/dialog';
import { signal } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { type Command } from './commands';
import { CommandPaletteComponent } from './command-palette.component';
import { CommandPaletteService } from './command-palette.service';

describe('CommandPaletteComponent', () => {
  let fixture: ComponentFixture<CommandPaletteComponent>;
  let ran: string[];
  let closed: number;

  const make = (id: string, label: string, group: Command['group']): Command => ({
    id,
    label,
    group,
    icon: 'inbox',
    run: () => ran.push(id),
  });

  beforeEach(() => {
    ran = [];
    closed = 0;
    TestBed.configureTestingModule({
      imports: [CommandPaletteComponent],
      providers: [
        {
          provide: CommandPaletteService,
          useValue: {
            commands: signal([
              make('inbox', 'Go to Inbox', 'Navigate'),
              make('settings', 'Go to Settings', 'Navigate'),
              make('dark', 'Use dark theme', 'Preferences'),
            ]),
          },
        },
        { provide: DialogRef, useValue: { close: () => (closed += 1) } },
      ],
    });
    fixture = TestBed.createComponent(CommandPaletteComponent);
    fixture.detectChanges();
  });

  function root(): HTMLElement {
    return fixture.nativeElement as HTMLElement;
  }

  function input(): HTMLInputElement {
    const el = root().querySelector<HTMLInputElement>('input[role="combobox"]');
    if (!el) throw new Error('combobox not rendered');
    return el;
  }

  function press(key: string): void {
    input().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    fixture.detectChanges();
  }

  function options(): HTMLElement[] {
    return Array.from(root().querySelectorAll<HTMLElement>('[role="option"]'));
  }

  it('renders grouped options with the first one active', () => {
    expect(options().length).toBe(3);
    expect(options()[0]?.getAttribute('aria-selected')).toBe('true');
    expect(input().getAttribute('aria-activedescendant')).toBe(options()[0]?.id ?? '');
  });

  it('moves with arrow keys (wrapping) and runs the active command on Enter', () => {
    press('ArrowDown');
    expect(options()[1]?.getAttribute('aria-selected')).toBe('true');
    press('ArrowUp');
    press('ArrowUp');
    expect(options()[2]?.getAttribute('aria-selected')).toBe('true');
    press('Enter');
    expect(ran).toEqual(['dark']);
    expect(closed).toBe(1);
  });

  it('filters as you type and shows an empty state', () => {
    input().value = 'sett';
    input().dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(options().map((o) => o.textContent?.trim())).toEqual(['Go to Settings']);

    input().value = 'nothing-matches';
    input().dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(options().length).toBe(0);
    expect(root().textContent).toContain('No commands match');
  });

  it('keeps focus on the combobox when Tab is pressed', () => {
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    input().dispatchEvent(tab);
    expect(tab.defaultPrevented).toBeTrue();
    expect(root().querySelector('[role="listbox"]')?.getAttribute('tabindex')).toBe('-1');
  });
});
