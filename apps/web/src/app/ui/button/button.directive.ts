import {
  Directive,
  ElementRef,
  booleanAttribute,
  computed,
  effect,
  inject,
  input,
} from '@angular/core';
import { MatTooltip } from '@angular/material/tooltip';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'soft' | 'danger' | 'link';
export type ButtonSize = 'sm' | 'md' | 'lg';

/**
 * Styles a native `<button>` or `<a>` as a Resolve button. Loading keeps the width stable,
 * shows a spinner, sets `aria-busy` and blocks activation. On anchors, disabled maps to
 * `aria-disabled` and removes the link from the tab order.
 */
@Directive({
  selector: 'button[rsButton], a[rsButton]',
  host: {
    '[class]': 'classes()',
    '[attr.aria-busy]': 'loading() ? "true" : null',
    '[attr.disabled]': 'isButton && (disabled() || loading()) ? "" : null',
    '[attr.aria-disabled]': '!isButton && (disabled() || loading()) ? "true" : null',
    '[attr.tabindex]': '!isButton && (disabled() || loading()) ? -1 : null',
    '(click)': 'guard($event)',
  },
})
export class ButtonDirective {
  readonly variant = input<ButtonVariant>('secondary');
  readonly size = input<ButtonSize>('md');
  readonly loading = input(false, { transform: booleanAttribute });
  readonly disabled = input(false, { transform: booleanAttribute });
  readonly block = input(false, { transform: booleanAttribute });

  protected readonly isButton =
    inject<ElementRef<HTMLElement>>(ElementRef).nativeElement.tagName === 'BUTTON';

  protected readonly classes = computed(() =>
    [
      'rs-btn',
      `rs-btn--${this.variant()}`,
      this.size() === 'md' ? '' : `rs-btn--${this.size()}`,
      this.block() ? 'rs-btn--block' : '',
    ]
      .filter(Boolean)
      .join(' '),
  );

  protected guard(event: Event): void {
    if (this.disabled() || this.loading()) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }
}

/**
 * Square icon-only button. `label` is required: it becomes the accessible name and the
 * tooltip, so an icon button can never ship unlabelled.
 */
@Directive({
  selector: 'button[rsIconButton], a[rsIconButton]',
  hostDirectives: [{ directive: MatTooltip }],
  host: {
    '[class]': 'classes()',
    '[attr.aria-label]': 'label()',
    '[attr.aria-busy]': 'loading() ? "true" : null',
    '[attr.disabled]': 'isButton && (disabled() || loading()) ? "" : null',
    '[attr.aria-disabled]': '!isButton && (disabled() || loading()) ? "true" : null',
    '(click)': 'guard($event)',
  },
})
export class IconButtonDirective {
  readonly label = input.required<string>();
  readonly variant = input<ButtonVariant>('ghost');
  readonly size = input<ButtonSize>('md');
  readonly loading = input(false, { transform: booleanAttribute });
  readonly disabled = input(false, { transform: booleanAttribute });
  /** Tooltip text; defaults to the label. Pass an empty string to suppress it. */
  readonly tooltip = input<string | undefined>(undefined);

  private readonly tip = inject(MatTooltip, { self: true });
  protected readonly isButton =
    inject<ElementRef<HTMLElement>>(ElementRef).nativeElement.tagName === 'BUTTON';

  protected readonly classes = computed(() =>
    [
      'rs-btn',
      'rs-btn--icon',
      `rs-btn--${this.variant()}`,
      this.size() === 'md' ? '' : `rs-btn--${this.size()}`,
    ]
      .filter(Boolean)
      .join(' '),
  );

  constructor() {
    this.tip.showDelay = 400;
    effect(() => {
      this.tip.message = this.tooltip() ?? this.label();
    });
  }

  protected guard(event: Event): void {
    if (this.disabled() || this.loading()) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }
}
