import { Injectable, inject, signal } from '@angular/core';
import { type Subscription } from 'rxjs';
import { healthResponseSchema, type HealthResponse } from '@resolve/shared';
import { ApiClient } from '../api/api-client';
import { type AppError, toAppError } from '../api/app-error';

export type ApiStatus =
  | { state: 'checking' }
  | { state: 'online'; health: HealthResponse }
  | { state: 'offline'; error: AppError };

/** Checks API liveness via GET /health and validates the payload with the shared schema. */
@Injectable({ providedIn: 'root' })
export class ApiStatusService {
  private readonly api = inject(ApiClient);
  private readonly _status = signal<ApiStatus>({ state: 'checking' });
  readonly status = this._status.asReadonly();

  private inFlight: Subscription | null = null;

  /** Starts a fresh check; an older in-flight check is cancelled so results never race. */
  refresh(): void {
    this.inFlight?.unsubscribe();
    this._status.set({ state: 'checking' });
    this.inFlight = this.api.get('/health', healthResponseSchema).subscribe({
      next: (health) => {
        this._status.set({ state: 'online', health });
      },
      error: (err: unknown) => {
        this._status.set({ state: 'offline', error: toAppError(err) });
      },
    });
  }
}
