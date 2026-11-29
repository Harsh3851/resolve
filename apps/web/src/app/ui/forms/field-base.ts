import {
  DestroyRef,
  Directive,
  type OnInit,
  booleanAttribute,
  computed,
  inject,
  input,
  signal,
} from '@angular/core';
import { type ControlValueAccessor, NgControl } from '@angular/forms';
import { type ErrorMessages, describeFirstError } from './form-errors';
import { required } from './validators';

let nextId = 0;

/**
 * Shared behaviour of the Resolve form controls: label/hint/error wiring with
 * aria-describedby + aria-invalid, required detection from the bound control's validators,
 * and errors shown once the control is touched (or the form marks everything touched on
 * submit). Works with Reactive Forms via `formControlName` / `[formControl]`.
 */
@Directive()
export abstract class FieldBase<T> implements ControlValueAccessor, OnInit {
  readonly label = input.required<string>();
  readonly hint = input<string>();
  readonly placeholder = input<string>('');
  readonly errorMessages = input<ErrorMessages>({});
  /** Marks a field explicitly optional in the label (use when most fields are required). */
  readonly optional = input(false, { transform: booleanAttribute });

  protected readonly ngControl = inject(NgControl, { self: true, optional: true });
  private readonly destroyRef = inject(DestroyRef);

  readonly inputId = `rs-field-${++nextId}`;
  readonly hintId = `${this.inputId}-hint`;
  readonly errorId = `${this.inputId}-error`;

  protected readonly value = signal<T>(this.emptyValue());
  protected readonly isDisabled = signal(false);
  /** Bumped on every control event so computed state re-evaluates under OnPush. */
  private readonly controlVersion = signal(0);

  private onChange: (value: T) => void = () => undefined;
  private onTouched: () => void = () => undefined;

  constructor() {
    if (this.ngControl) this.ngControl.valueAccessor = this;
  }

  protected readonly required = computed(() => {
    this.controlVersion();
    return this.ngControl?.control?.hasValidator(required) ?? false;
  });

  readonly errorText = computed(() => {
    this.controlVersion();
    const control = this.ngControl?.control;
    if (!control || !control.invalid || !control.touched) return null;
    return describeFirstError(control.errors, this.label(), this.errorMessages());
  });

  protected readonly describedBy = computed(() => {
    const ids = [this.errorText() ? this.errorId : null, this.hint() ? this.hintId : null];
    return ids.filter((id) => id !== null).join(' ') || null;
  });

  ngOnInit(): void {
    const control = this.ngControl?.control;
    if (!control) return;
    const sub = control.events.subscribe(() => {
      this.controlVersion.update((v) => v + 1);
    });
    this.destroyRef.onDestroy(() => {
      sub.unsubscribe();
    });
  }

  protected abstract emptyValue(): T;

  protected updateValue(value: T): void {
    this.value.set(value);
    this.onChange(value);
  }

  protected markTouched(): void {
    this.onTouched();
  }

  writeValue(value: T | null | undefined): void {
    this.value.set(value ?? this.emptyValue());
  }

  registerOnChange(fn: (value: T) => void): void {
    this.onChange = fn;
  }

  registerOnTouched(fn: () => void): void {
    this.onTouched = fn;
  }

  setDisabledState(isDisabled: boolean): void {
    this.isDisabled.set(isDisabled);
  }
}
