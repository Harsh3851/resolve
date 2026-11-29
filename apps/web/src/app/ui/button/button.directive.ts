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

/**
 * Blocks activation of a loading (or aria-disabled) control. A capture listener on the element
 * runs before any click handler bound in templates, and preventDefault also cancels implicit
 * form submission.
 */
function blockWhenInactive(el: HTMLElement, inactive: () => boolean): void {
  el.addEventListener(
    'click',
    (event) => {
      if (!inactive()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    },
    { capture: true },
  );
}

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'soft' | 'danger' | 'link';
export type ButtonSize = 'sm' | 'md' | 'lg';

/**
 * Styles a native `<button>` or `<a>` as a Resolve button. Loading keeps the width stable,
 * shows a spinner and sets `aria-busy` + `aria-disabled` while staying focusable (a natively
 * disabled button would drop keyboard focus mid-action); the click guard blocks activation.
 * On anchors, disabled maps to `aria-disabled` and removes the link from the tab order.
 */
@Directive({
  selector: 'button[rsButton], a[rsButton]',
  host: {
    '[class]': 'classes()',
    '[attr.aria-busy]': 'loading() ? "true" : null',
    '[attr.disabled]': 'isButton && disabled() ? "" : null',
    '[attr.aria-disabled]': 'loading() || (!isButton && disabled()) ? "true" : null',
    '[attr.tabindex]': '!isButton && disabled() ? -1 : null',
  },
})
export class ButtonDirective {
  readonly variant = input<ButtonVariant>('secondary');
  readonly size = input<ButtonSize>('md');
  readonly loading = input(false, { transform: booleanAttribute });
  readonly disabled = input(false, { transform: booleanAttribute });
  readonly block = input(false, { transform: booleanAttribute });

  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  protected readonly isButton = this.el.tagName === 'BUTTON';

  constructor() {
    blockWhenInactive(this.el, () => this.disabled() || this.loading());
  }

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
    '[attr.disabled]': 'isButton && disabled() ? "" : null',
    '[attr.aria-disabled]': 'loading() || (!isButton && disabled()) ? "true" : null',
    '[attr.tabindex]': '!isButton && disabled() ? -1 : null',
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
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  protected readonly isButton = this.el.tagName === 'BUTTON';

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
    blockWhenInactive(this.el, () => this.disabled() || this.loading());
    this.tip.showDelay = 400;
    effect(() => {
      this.tip.message = this.tooltip() ?? this.label();
    });
  }
}
