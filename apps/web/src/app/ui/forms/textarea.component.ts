import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { FieldBase } from './field-base';
import { FieldChromeComponent } from './field-chrome';

/** Multi-line text input with an optional live character counter. */
@Component({
  selector: 'rs-textarea',
  imports: [FieldChromeComponent],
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
      @if (maxLength(); as max) {
        <span rsFieldLabelAside class="rs-field__counter" aria-hidden="true">
          {{ value().length }} / {{ max }}
        </span>
      }
      <div
        class="rs-field__box rs-field__box--textarea"
        [class.rs-field__box--invalid]="!!errorText()"
        [class.rs-field__box--disabled]="isDisabled()"
      >
        <textarea
          class="rs-field__input"
          [id]="inputId"
          [rows]="rows()"
          [value]="value()"
          [placeholder]="placeholder()"
          [disabled]="isDisabled()"
          [attr.maxlength]="maxLength() ?? null"
          [attr.aria-invalid]="errorText() ? 'true' : null"
          [attr.aria-describedby]="describedBy()"
          [attr.aria-required]="required() ? 'true' : null"
          (input)="onInput($event)"
          (blur)="markTouched()"
        ></textarea>
      </div>
    </rs-field-chrome>
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TextareaComponent extends FieldBase<string> {
  readonly rows = input(4);
  readonly maxLength = input<number>();

  protected emptyValue(): string {
    return '';
  }

  protected onInput(event: Event): void {
    this.updateValue((event.target as HTMLTextAreaElement).value);
  }
}
