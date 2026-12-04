import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { MAT_DIALOG_DATA, MatDialogModule } from '@angular/material/dialog';
import { ButtonDirective, IconButtonDirective } from '../../ui/button/button.directive';
import { IconComponent } from '../../ui/icon/icon.component';

export interface AttachmentViewerData {
  readonly name: string;
  /** Human-readable size ("485 KB"). */
  readonly size: string;
  /** A blob: URL owned by the caller (it is revoked with the thread, not by the viewer). */
  readonly src: string;
  /** Saves the original file (fetched again as an attachment, with its verified extension). */
  readonly download: () => Promise<void>;
}

/**
 * Full-size view of an image attachment (ADR-0022): a modal dialog, so focus is trapped inside,
 * Esc and the close button close it and focus returns to the thumbnail. The image starts fitted
 * to the screen; "Actual size" shows it 1:1 in a scrollable area.
 */
@Component({
  selector: 'rs-attachment-viewer',
  imports: [MatDialogModule, ButtonDirective, IconButtonDirective, IconComponent],
  template: `
    <header class="bar">
      <div class="title">
        <h2 mat-dialog-title class="name" [attr.title]="data.name">{{ data.name }}</h2>
        <span class="size">{{ data.size }}</span>
      </div>
      <div class="actions">
        <button
          type="button"
          rsIconButton
          [label]="fit() ? 'Actual size' : 'Fit to screen'"
          [attr.aria-pressed]="!fit()"
          (click)="fit.set(!fit())"
          data-testid="viewer-zoom"
        >
          <rs-icon [name]="fit() ? 'zoom-in' : 'zoom-out'" />
        </button>
        <button
          type="button"
          rsButton
          size="sm"
          variant="secondary"
          [loading]="saving()"
          (click)="save()"
          data-testid="viewer-download"
        >
          <rs-icon name="download" /> Download
        </button>
        <button
          type="button"
          rsIconButton
          label="Close"
          mat-dialog-close
          cdkFocusInitial
          data-testid="viewer-close"
        >
          <rs-icon name="x" />
        </button>
      </div>
    </header>
    <div class="stage" [class.actual]="!fit()" tabindex="0" aria-label="Image">
      <img [src]="data.src" [alt]="data.name" data-testid="viewer-image" />
    </div>
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      max-height: 92vh;
      max-height: 92dvh;
      overflow: hidden;
    }
    .bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: var(--rs-space-2);
      padding: var(--rs-space-3) var(--rs-space-3) var(--rs-space-3) var(--rs-space-4);
      border-bottom: 1px solid var(--rs-border);
    }
    .title {
      display: grid;
      flex: 1 1 10rem;
      min-width: 0;
    }
    .name[mat-dialog-title] {
      margin: 0;
      padding: 0;
      overflow: hidden;
      font: var(--rs-text-body-strong);
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .name[mat-dialog-title]::before {
      display: none;
    }
    .size {
      color: var(--rs-text-muted);
      font: var(--rs-text-caption);
    }
    .actions {
      display: flex;
      align-items: center;
      gap: var(--rs-space-1);
    }
    .stage {
      display: grid;
      flex: 1;
      place-items: center;
      min-height: 0;
      padding: var(--rs-space-3);
      overflow: hidden;
      background: var(--rs-surface-sunken);
    }
    .stage:focus-visible {
      outline-offset: -2px;
    }
    .stage img {
      display: block;
      max-width: 100%;
      max-height: calc(92dvh - 7rem);
      object-fit: contain;
      border-radius: var(--rs-radius-sm);
    }
    .stage.actual {
      place-items: start;
      overflow: auto;
    }
    .stage.actual img {
      max-width: none;
      max-height: none;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AttachmentViewerComponent {
  protected readonly data = inject<AttachmentViewerData>(MAT_DIALOG_DATA);
  protected readonly fit = signal(true);
  protected readonly saving = signal(false);

  protected async save(): Promise<void> {
    if (this.saving()) return;
    this.saving.set(true);
    try {
      await this.data.download();
    } finally {
      this.saving.set(false);
    }
  }
}
