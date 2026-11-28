import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { MAT_DIALOG_DATA, MatDialogModule } from '@angular/material/dialog';
import { ButtonDirective } from '../button/button.directive';
import { IconComponent } from '../icon/icon.component';

export interface ConfirmOptions {
  readonly title: string;
  readonly message: string;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  /** `danger` styles the confirm action red, for destructive or irreversible actions. */
  readonly tone?: 'default' | 'danger';
}

/**
 * Confirmation for consequential actions. Focus starts on Cancel (the safe choice), Esc and
 * the backdrop cancel, and focus returns to the trigger when the dialog closes.
 */
@Component({
  selector: 'rs-confirm-dialog',
  imports: [MatDialogModule, ButtonDirective, IconComponent],
  template: `
    <div class="head">
      @if (data.tone === 'danger') {
        <span class="glyph" aria-hidden="true"><rs-icon name="triangle-alert" [size]="18" /></span>
      }
      <h2 mat-dialog-title>{{ data.title }}</h2>
    </div>
    <mat-dialog-content>
      <p>{{ data.message }}</p>
    </mat-dialog-content>
    <mat-dialog-actions>
      <button type="button" rsButton variant="secondary" [mat-dialog-close]="false" cdkFocusInitial>
        {{ data.cancelLabel ?? 'Cancel' }}
      </button>
      <button
        type="button"
        rsButton
        [variant]="data.tone === 'danger' ? 'danger' : 'primary'"
        [mat-dialog-close]="true"
      >
        {{ data.confirmLabel ?? 'Confirm' }}
      </button>
    </mat-dialog-actions>
  `,
  styles: `
    .head {
      display: flex;
      align-items: center;
      gap: var(--rs-space-3);
      padding: 20px 24px 4px;
    }
    .head [mat-dialog-title] {
      padding: 0;
    }
    .head [mat-dialog-title]::before {
      display: none;
    }
    .glyph {
      display: grid;
      place-items: center;
      width: 2rem;
      height: 2rem;
      border-radius: var(--rs-radius-md);
      background: var(--rs-danger-bg);
      color: var(--rs-danger-fg);
    }
    mat-dialog-actions {
      gap: var(--rs-space-2);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ConfirmDialogComponent {
  protected readonly data = inject<ConfirmOptions>(MAT_DIALOG_DATA);
}
