import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';

export type AvatarSize = 20 | 24 | 28 | 32 | 40 | 48;
export type Presence = 'online' | 'away' | 'offline';

/**
 * Up to two initials: the first letter (or digit) of the first and last words. An address in
 * angle brackets and notes in parentheses are ignored ("Priya Kumar <p@x.com>" is "PK"), and
 * words without a letter or digit are skipped, so punctuation never becomes an initial.
 */
export function initialsOf(name: string): string {
  const letters = name
    .replace(/<[^>]*>?/g, ' ')
    .replace(/\([^)]*\)?/g, ' ')
    .split(/\s+/)
    .map((w) => /[\p{L}\p{N}]/u.exec(w)?.[0] ?? '')
    .filter(Boolean);
  if (letters.length === 0) return '?';
  const first = letters[0] ?? '';
  const last = letters.length > 1 ? (letters[letters.length - 1] ?? '') : '';
  return (first + last).toUpperCase();
}

/** Stable colour slot 1-8 from the name, so a person keeps their colour everywhere. */
export function colorSlotOf(name: string): number {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return (hash % 8) + 1;
}

@Component({
  selector: 'rs-avatar',
  template: `
    @if (src() && !failed()) {
      <img [src]="src()" alt="" (error)="failed.set(true)" />
    } @else {
      <span class="initials" aria-hidden="true">{{ initials() }}</span>
    }
    @if (presence(); as p) {
      <span class="presence presence-{{ p }}" aria-hidden="true"></span>
    }
  `,
  styles: `
    :host {
      position: relative;
      display: inline-grid;
      place-items: center;
      flex-shrink: 0;
      width: var(--_size);
      height: var(--_size);
      border-radius: 50%;
      background: var(--_bg);
      color: var(--rs-avatar-text);
      font: 600 calc(var(--_size) * 0.4) / 1 var(--rs-font-sans);
      letter-spacing: 0;
      user-select: none;
    }
    :host(.square) {
      border-radius: calc(var(--_size) * 0.25);
    }
    img {
      width: 100%;
      height: 100%;
      border-radius: inherit;
      object-fit: cover;
    }
    .presence {
      position: absolute;
      right: -1px;
      bottom: -1px;
      width: max(8px, calc(var(--_size) * 0.3));
      height: max(8px, calc(var(--_size) * 0.3));
      border: 2px solid var(--rs-surface-raised);
      border-radius: 50%;
    }
    .presence-online {
      background: var(--rs-success-solid);
    }
    .presence-away {
      background: var(--rs-warning-solid);
    }
    .presence-offline {
      background: var(--rs-surface-raised);
      box-shadow: inset 0 0 0 2px var(--rs-text-subtle);
    }
  `,
  host: {
    role: 'img',
    '[attr.aria-label]': 'ariaLabel()',
    '[class.square]': 'shape() === "square"',
    '[style.--_size.px]': 'size()',
    '[style.--_bg]': '"var(--rs-avatar-" + slot() + ")"',
  },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AvatarComponent {
  readonly name = input.required<string>();
  readonly src = input<string>();
  readonly size = input<AvatarSize>(28);
  readonly shape = input<'circle' | 'square'>('circle');
  readonly presence = input<Presence>();

  protected readonly failed = signal(false);
  protected readonly initials = computed(() => initialsOf(this.name()));
  protected readonly slot = computed(() => colorSlotOf(this.name()));
  protected readonly ariaLabel = computed(() => {
    const p = this.presence();
    return p ? `${this.name()} (${p})` : this.name();
  });
}
