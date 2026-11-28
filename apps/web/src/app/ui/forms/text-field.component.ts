import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';
import { IconButtonDirective } from '../button/button.directive';
import { IconComponent } from '../icon/icon.component';
import { type IconName } from '../icon/icons';
import { FieldBase } from './field-base';
import { FieldChromeComponent } from './field-chrome';

export type TextFieldType = 'text' | 'email' | 'password' | 'search' | 'url' | 'tel';

/** Single-line text input with label, hint, validation message and optional leading icon. */
@Component({
  selector: 'rs-text-field',
  imports: [FieldChromeComponent, IconComponent, IconButtonDirective],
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
        @if (icon(); as iconName) {
          <rs-icon [name]="iconName" />
        }
        <input
          class="rs-field__input"
          [id]="inputId"
          [type]="effectiveType()"
          [value]="value()"
          [placeholder]="placeholder()"
          [disabled]="isDisabled()"
          [attr.autocomplete]="autocomplete() ?? null"
          [attr.inputmode]="inputmode() ?? null"
          [attr.aria-invalid]="errorText() ? 'true' : null"
          [attr.aria-describedby]="describedBy()"
          [attr.aria-required]="required() ? 'true' : null"
          (input)="onInput($event)"
          (blur)="markTouched()"
        />
        @if (type() === 'password') {
          <span class="rs-field__adornment">
            <button
              type="button"
              rsIconButton
              size="sm"
              [label]="revealed() ? 'Hide password' : 'Show password'"
              [attr.aria-pressed]="revealed()"
              [disabled]="isDisabled()"
              (click)="revealed.set(!revealed())"
            >
              <rs-icon [name]="revealed() ? 'eye-off' : 'eye'" />
            </button>
          </span>
        }
      </div>
    </rs-field-chrome>
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TextFieldComponent extends FieldBase<string> {
  readonly type = input<TextFieldType>('text');
  readonly icon = input<IconName>();
  readonly autocomplete = input<string>();
  readonly inputmode = input<string>();

  protected readonly revealed = signal(false);
  protected readonly effectiveType = computed(() =>
    this.type() === 'password' && this.revealed() ? 'text' : this.type(),
  );

  protected emptyValue(): string {
    return '';
  }

  protected onInput(event: Event): void {
    this.updateValue((event.target as HTMLInputElement).value);
  }
}
