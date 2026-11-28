import { DOCUMENT } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';

const MAC_SYMBOLS: Record<string, string> = {
  Mod: '⌘',
  Alt: '⌥',
  Shift: '⇧',
  Ctrl: '⌃',
  Enter: '↵',
  ArrowUp: '↑',
  ArrowDown: '↓',
  Escape: 'Esc',
};
const PC_SYMBOLS: Record<string, string> = {
  Mod: 'Ctrl',
  Enter: '↵',
  ArrowUp: '↑',
  ArrowDown: '↓',
  Escape: 'Esc',
};
const SPOKEN: Record<string, string> = {
  Mod: 'Command',
  ArrowUp: 'Up arrow',
  ArrowDown: 'Down arrow',
  Escape: 'Escape',
};

interface NavigatorWithUaData {
  readonly userAgentData?: { readonly platform?: string };
  readonly userAgent: string;
}

/** Apple detection for shortcut glyphs: UA Client Hints first, then the user-agent string. */
export function isApplePlatform(nav: NavigatorWithUaData | undefined): boolean {
  const platform = nav?.userAgentData?.platform ?? nav?.userAgent ?? '';
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/**
 * Keyboard shortcut hint. Pass keys as a "+" separated string ("Mod+K", "G I" for a
 * sequence). `Mod` renders as ⌘ on Apple platforms and Ctrl elsewhere.
 */
@Component({
  selector: 'rs-kbd',
  template: `
    <span class="keys" aria-hidden="true">
      @for (key of displayKeys(); track $index) {
        <kbd>{{ key }}</kbd>
      }
    </span>
    <span class="rs-visually-hidden">{{ spoken() }}</span>
  `,
  styles: `
    :host {
      display: inline-flex;
      vertical-align: middle;
    }
    .keys {
      display: inline-flex;
      gap: 0.1875rem;
    }
    kbd {
      display: inline-grid;
      place-items: center;
      min-width: 1.25rem;
      height: 1.25rem;
      padding: 0 0.3125rem;
      border: 1px solid var(--rs-border);
      border-bottom-width: 2px;
      border-radius: var(--rs-radius-xs);
      background: var(--rs-surface-raised);
      color: var(--rs-text-muted);
      font: 500 0.6875rem/1 var(--rs-font-sans);
      letter-spacing: 0;
    }
    :host(.subtle) kbd {
      border-color: transparent;
      background: var(--rs-surface-hover);
    }
  `,
  host: { '[class.subtle]': 'subtle()' },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class KbdComponent {
  readonly keys = input.required<string>();
  readonly subtle = input(false);

  private readonly apple = isApplePlatform(inject(DOCUMENT).defaultView?.navigator);

  private readonly parts = computed(() =>
    this.keys()
      .split(/[+ ]/)
      .map((k) => k.trim())
      .filter(Boolean),
  );

  protected readonly displayKeys = computed(() => {
    const map = this.apple ? MAC_SYMBOLS : PC_SYMBOLS;
    return this.parts().map((k) => map[k] ?? (k.length === 1 ? k.toUpperCase() : k));
  });

  protected readonly spoken = computed(() =>
    this.parts()
      .map((k) => (k === 'Mod' && !this.apple ? 'Control' : (SPOKEN[k] ?? k)))
      .join(this.keys().includes('+') ? ' plus ' : ' then '),
  );
}
