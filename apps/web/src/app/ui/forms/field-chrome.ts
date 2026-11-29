import { ChangeDetectionStrategy, Component, booleanAttribute, input } from '@angular/core';
import { IconComponent } from '../icon/icon.component';

/** Label + hint/error frame shared by every field wrapper. The control is projected. */
@Component({
  selector: 'rs-field-chrome',
  imports: [IconComponent],
  template: `
    <div class="rs-field__label-row">
      <label class="rs-field__label" [attr.for]="inputId()">
        {{ label() }}
        @if (required()) {
          <span class="rs-field__required" aria-hidden="true">*</span>
        }
      </label>
      @if (optional()) {
        <span class="rs-field__optional">Optional</span>
      }
      <ng-content select="[rsFieldLabelAside]" />
    </div>
    <ng-content />
    @if (errorText(); as error) {
      <p class="rs-field__error" [id]="errorId()">
        <rs-icon name="circle-alert" [size]="14" />
        <span>{{ error }}</span>
      </p>
    }
    @if (hint()) {
      <!-- The hint stays visible with an error: format rules matter most then. -->
      <p class="rs-field__hint" [id]="hintId()">{{ hint() }}</p>
    }
  `,
  host: { class: 'rs-field' },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FieldChromeComponent {
  readonly label = input.required<string>();
  readonly inputId = input.required<string>();
  readonly hintId = input.required<string>();
  readonly errorId = input.required<string>();
  readonly hint = input<string | undefined>();
  readonly errorText = input<string | null>(null);
  readonly required = input(false, { transform: booleanAttribute });
  readonly optional = input(false, { transform: booleanAttribute });
}
