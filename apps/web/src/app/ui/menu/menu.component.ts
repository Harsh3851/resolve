import {
  ChangeDetectionStrategy,
  Component,
  booleanAttribute,
  input,
  output,
  viewChild,
} from '@angular/core';
import { MatMenuModule, MatMenuTrigger } from '@angular/material/menu';
import { MatTooltip } from '@angular/material/tooltip';
import { type ButtonSize, type ButtonVariant } from '../button/button.directive';
import { IconComponent } from '../icon/icon.component';
import { type IconName } from '../icon/icons';
import { KbdComponent } from '../kbd/kbd.component';

export interface MenuItem<Id extends string = string> {
  readonly id: Id;
  readonly label: string;
  readonly icon?: IconName;
  readonly shortcut?: string;
  readonly disabled?: boolean;
  readonly danger?: boolean;
  /** Shows a check mark (single-choice menus such as theme selection). */
  readonly checked?: boolean;
  /** Draws a divider above this item. */
  readonly separatorBefore?: boolean;
}

/**
 * Dropdown menu on Angular Material's menu (roving focus, typeahead, Esc to close, focus
 * return). The trigger is rendered here; project custom trigger content or use `label`/`icon`.
 */
@Component({
  selector: 'rs-menu',
  imports: [MatMenuModule, MatTooltip, IconComponent, KbdComponent],
  template: `
    <button
      type="button"
      [class]="triggerClasses()"
      [matMenuTriggerFor]="menu"
      [attr.aria-label]="ariaLabel() ?? null"
      [disabled]="disabled()"
      [matTooltip]="iconOnly() ? (ariaLabel() ?? '') : ''"
      matTooltipShowDelay="400"
      [attr.data-testid]="triggerTestId() ?? null"
      data-menu-trigger
    >
      <ng-content />
      @if (icon(); as name) {
        <rs-icon [name]="name" />
      }
      @if (label()) {
        <span>{{ label() }}</span>
      }
      @if (caret()) {
        <rs-icon class="caret" name="chevron-down" [size]="14" />
      }
    </button>
    <mat-menu #menu="matMenu" class="rs-menu-panel" [xPosition]="align()">
      @if (header()) {
        <div class="rs-menu-header" role="presentation">{{ header() }}</div>
      }
      @for (item of items(); track item.id) {
        @if (item.separatorBefore) {
          <div class="separator" role="separator"></div>
        }
        <button
          mat-menu-item
          type="button"
          [disabled]="!!item.disabled"
          [class.rs-menu-item--danger]="!!item.danger"
          [role]="item.checked !== undefined ? 'menuitemradio' : 'menuitem'"
          [attr.aria-checked]="item.checked !== undefined ? item.checked : null"
          (click)="selected.emit(item.id)"
        >
          @if (item.icon) {
            <rs-icon [name]="item.icon" />
          }
          <span>{{ item.label }}</span>
          @if (item.checked) {
            <rs-icon class="rs-menu-item__check" name="check" />
          } @else if (item.shortcut) {
            <rs-kbd class="rs-menu-item__shortcut" [keys]="item.shortcut" [subtle]="true" />
          }
        </button>
      }
    </mat-menu>
  `,
  styles: `
    :host {
      display: inline-flex;
      min-width: 0;
    }
    .caret {
      color: var(--rs-text-subtle);
    }
    .separator {
      height: 1px;
      margin: var(--rs-space-1) calc(var(--rs-space-1) * -1);
      background: var(--rs-border);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MenuComponent<Id extends string = string> {
  readonly items = input.required<readonly MenuItem<Id>[]>();
  readonly label = input<string>();
  readonly icon = input<IconName>();
  readonly ariaLabel = input<string>();
  readonly header = input<string>();
  readonly variant = input<ButtonVariant>('secondary');
  readonly size = input<ButtonSize>('md');
  readonly caret = input(false, { transform: booleanAttribute });
  readonly iconOnly = input(false, { transform: booleanAttribute });
  readonly disabled = input(false, { transform: booleanAttribute });
  readonly align = input<'before' | 'after'>('after');
  readonly triggerTestId = input<string>();
  /** Extra classes for the trigger (e.g. a full-width sidebar trigger). */
  readonly triggerClass = input('');

  readonly selected = output<Id>();

  private readonly trigger = viewChild.required(MatMenuTrigger);

  protected triggerClasses(): string {
    return [
      'rs-btn',
      `rs-btn--${this.variant()}`,
      this.size() === 'md' ? '' : `rs-btn--${this.size()}`,
      this.iconOnly() ? 'rs-btn--icon' : '',
      this.triggerClass(),
    ]
      .filter(Boolean)
      .join(' ');
  }

  open(): void {
    this.trigger().openMenu();
  }
}
