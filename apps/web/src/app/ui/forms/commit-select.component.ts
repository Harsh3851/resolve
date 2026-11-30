import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  booleanAttribute,
  computed,
  effect,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { ButtonDirective } from '../button/button.directive';
import { type SelectOption } from './select.component';

/** Keys that move through a closed native select without the person choosing anything. */
const NAVIGATION_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

/** Typeahead: a printable key on a closed select also jumps to an option. */
function isNavigation(key: string): boolean {
  return NAVIGATION_KEYS.has(key) || (key.length === 1 && key !== ' ');
}

/**
 * Native select that applies a value only when the person confirms it. Every select that
 * saves, filters or navigates uses it (an e2e guard enforces this).
 *
 * On Windows and Linux, arrow keys on a focused closed select fire `change` on every press,
 * so a keyboard user browsing options would save each one: three ArrowDowns closed a ticket
 * (Phase 3 web review H1, the same class as the Phase 2 role select H2). Here, a change that
 * follows arrow, Home/End or typeahead keys is only staged, and Apply, Enter or Escape decides.
 * A choice made with the pointer, a touch picker, or the open listbox (Enter/Space) applies at
 * once, because those are explicit.
 */
@Component({
  selector: 'rs-commit-select',
  imports: [ButtonDirective],
  template: `
    <span class="wrap">
      <select
        #el
        class="rs-input"
        [class.rs-input--sm]="size() === 'sm'"
        [attr.id]="inputId() ?? null"
        [attr.aria-label]="ariaLabel() ?? null"
        [attr.aria-describedby]="staged() !== null ? hintId : null"
        [attr.data-testid]="testId() ?? null"
        [attr.data-staged]="staged() !== null ? '' : null"
        [disabled]="disabled()"
        (pointerdown)="lastKey = null"
        (keydown)="onKeydown($event)"
        (change)="onChange($any($event.target).value)"
      >
        @for (o of options(); track o.value) {
          <option [value]="o.value" [selected]="o.value === shown()" [disabled]="o.disabled">
            {{ o.label }}
          </option>
        }
      </select>
      @if (staged() !== null) {
        <span class="staged">
          <button
            type="button"
            rsButton
            size="sm"
            variant="primary"
            (click)="apply()"
            [attr.data-testid]="testId() ? testId() + '-apply' : null"
          >
            Apply
          </button>
          <button type="button" rsButton size="sm" variant="ghost" (click)="revert()">
            Cancel
          </button>
          <span class="hint" [id]="hintId"
            >Not applied yet: press Enter or Apply, Esc to cancel.</span
          >
        </span>
      }
    </span>
  `,
  styles: `
    :host {
      display: block;
      min-width: 0;
    }
    .wrap,
    .staged {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--rs-space-1-5);
    }
    select {
      flex: 1 1 8rem;
    }
    [data-staged] {
      border-color: var(--rs-warning-border);
    }
    .hint {
      flex-basis: 100%;
      color: var(--rs-text-muted);
      font: var(--rs-text-caption);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CommitSelectComponent {
  private static nextId = 0;

  readonly options = input.required<readonly SelectOption[]>();
  /** The applied value (server or URL state). */
  readonly value = input.required<string>();
  readonly inputId = input<string>();
  /** Accessible name when no `<label for>` points at `inputId`. */
  readonly ariaLabel = input<string>();
  readonly testId = input<string>();
  readonly size = input<'sm' | 'md'>('sm');
  readonly disabled = input(false, { transform: booleanAttribute });
  /** Emitted once per confirmed choice that differs from `value`. */
  readonly commit = output<string>();

  private readonly el = viewChild<ElementRef<HTMLSelectElement>>('el');
  protected readonly hintId = `rs-commit-select-hint-${CommitSelectComponent.nextId++}`;
  protected readonly staged = signal<string | null>(null);
  protected readonly shown = computed(() => this.staged() ?? this.value());
  protected lastKey: string | null = null;

  constructor() {
    // A newer applied value (live update, our own save) that matches the staged one ends it.
    effect(() => {
      const value = this.value();
      if (this.staged() === value) this.staged.set(null);
    });
  }

  protected onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      if (this.staged() !== null) {
        event.preventDefault();
        this.apply();
      }
      return;
    }
    if (event.key === 'Escape' && this.staged() !== null) {
      event.preventDefault();
      event.stopPropagation();
      this.revert();
      return;
    }
    this.lastKey = event.key;
  }

  protected onChange(next: string): void {
    const key = this.lastKey;
    this.lastKey = null;
    if (key !== null && isNavigation(key)) {
      this.staged.set(next === this.value() ? null : next);
      return;
    }
    this.staged.set(null);
    if (next !== this.value()) this.emit(next);
  }

  apply(): void {
    const next = this.staged();
    this.staged.set(null);
    if (next !== null && next !== this.value()) this.emit(next);
    this.el()?.nativeElement.focus();
  }

  /**
   * The DOM shows the applied value until the parent accepts the change (it may confirm
   * first, or refuse): the `value` input then moves the selection through the bindings.
   */
  private emit(next: string): void {
    this.commit.emit(next);
    const el = this.el()?.nativeElement;
    if (el) el.value = this.value();
  }

  revert(): void {
    this.staged.set(null);
    const el = this.el()?.nativeElement;
    if (el) {
      el.value = this.value();
      el.focus();
    }
  }
}
