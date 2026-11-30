import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { IconComponent } from '../icon/icon.component';
import { FieldBase } from './field-base';
import { FieldChromeComponent } from './field-chrome';

export interface SelectOption<V extends string = string> {
  readonly value: V;
  readonly label: string;
  readonly disabled?: boolean;
}

/**
 * Native `<select>` with Resolve styling: keeps platform keyboard behaviour, mobile pickers
 * and screen reader support for free. Values are strings (map to domain types at the edge).
 * It only edits form state (`data-local-state`); a submit button applies it. Anything that
 * saves on choice uses `rs-commit-select`.
 */
@Component({
  selector: 'rs-select',
  imports: [FieldChromeComponent, IconComponent],
  template: `
    <rs-field-chrome
      [label]="label()"
      [inputId]="inputId"
      [hintId]="hintId"
      [errorId]="errorId"
      [hint]="hint()"
      [errorText]="errorText()"
      [required]="required()"
      [optional]="optional()"
    >
      <div
        class="rs-field__box"
        [class.rs-field__box--invalid]="!!errorText()"
        [class.rs-field__box--disabled]="isDisabled()"
      >
        <select
          data-local-state
          class="rs-field__input"
          [id]="inputId"
          [disabled]="isDisabled()"
          [attr.aria-invalid]="errorText() ? 'true' : null"
          [attr.aria-describedby]="describedBy()"
          [attr.aria-required]="required() ? 'true' : null"
          (change)="onChangeEvent($event)"
          (blur)="markTouched()"
        >
          @if (placeholder()) {
            <option value="" disabled [selected]="value() === ''">{{ placeholder() }}</option>
          }
          @for (opt of options(); track opt.value) {
            <option
              [value]="opt.value"
              [disabled]="!!opt.disabled"
              [selected]="opt.value === value()"
            >
              {{ opt.label }}
            </option>
          }
        </select>
        <rs-icon class="rs-field__chevron" name="chevrons-up-down" [size]="14" />
      </div>
    </rs-field-chrome>
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SelectComponent extends FieldBase<string> {
  readonly options = input.required<readonly SelectOption[]>();

  protected emptyValue(): string {
    return '';
  }

  protected onChangeEvent(event: Event): void {
    this.updateValue((event.target as HTMLSelectElement).value);
  }
}
