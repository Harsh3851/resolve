import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, inject, signal } from '@angular/core';

/** Browser connectivity as a signal (navigator.onLine plus online/offline events). */
@Injectable({ providedIn: 'root' })
export class NetworkStatusService {
  private readonly win = inject(DOCUMENT).defaultView;
  private readonly _online = signal(this.win?.navigator.onLine ?? true);
  readonly online = this._online.asReadonly();

  constructor() {
    const up = (): void => {
      this._online.set(true);
    };
    const down = (): void => {
      this._online.set(false);
    };
    this.win?.addEventListener('online', up);
    this.win?.addEventListener('offline', down);
    inject(DestroyRef).onDestroy(() => {
      this.win?.removeEventListener('online', up);
      this.win?.removeEventListener('offline', down);
    });
  }
}
