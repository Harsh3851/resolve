import { HttpClient } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { healthResponseSchema, type HealthResponse } from '@resolve/shared';
import { catchError, map, of } from 'rxjs';

export type ApiStatus =
  { state: 'checking' } | { state: 'online'; health: HealthResponse } | { state: 'offline' };

/** Checks API liveness via GET /health and validates the payload with the shared schema. */
@Injectable({ providedIn: 'root' })
export class ApiStatusService {
  private readonly http = inject(HttpClient);
  private readonly _status = signal<ApiStatus>({ state: 'checking' });
  readonly status = this._status.asReadonly();

  refresh(): void {
    this._status.set({ state: 'checking' });
    this.http
      .get<unknown>('/health')
      .pipe(
        map((body): ApiStatus => {
          const parsed = healthResponseSchema.safeParse(body);
          return parsed.success ? { state: 'online', health: parsed.data } : { state: 'offline' };
        }),
        catchError(() => of<ApiStatus>({ state: 'offline' })),
      )
      .subscribe((s) => {
        this._status.set(s);
      });
  }
}
