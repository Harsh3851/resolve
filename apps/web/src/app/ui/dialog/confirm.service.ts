import { Injectable, inject } from '@angular/core';
import { MatDialog, MatDialogConfig } from '@angular/material/dialog';
import { firstValueFrom } from 'rxjs';
import { ConfirmDialogComponent, type ConfirmOptions } from './confirm-dialog.component';

/** `await confirm.ask({...})` resolves true only when the person explicitly confirms. */
@Injectable({ providedIn: 'root' })
export class ConfirmService {
  private readonly dialog = inject(MatDialog);

  async ask(options: ConfirmOptions): Promise<boolean> {
    const config = Object.assign(new MatDialogConfig<ConfirmOptions>(), {
      data: options,
      width: '28rem',
      maxWidth: 'calc(100vw - 2rem)',
      role: options.tone === 'danger' ? 'alertdialog' : 'dialog',
      // Honours cdkFocusInitial, so focus starts on Cancel (the safe choice).
      autoFocus: 'first-tabbable',
      restoreFocus: true,
      backdropClass: 'rs-backdrop',
    });
    const ref = this.dialog.open<ConfirmDialogComponent, ConfirmOptions, boolean>(
      ConfirmDialogComponent,
      config,
    );
    const result = await firstValueFrom(ref.afterClosed());
    return result === true;
  }
}
