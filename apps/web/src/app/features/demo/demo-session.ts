import { Injectable, inject } from '@angular/core';
import {
  type DemoSessionResponse,
  type DemoStatusResponse,
  demoSessionResponseSchema,
  demoStatusResponseSchema,
} from '@resolve/shared';
import { type Observable } from 'rxjs';
import { ApiClient } from '../../core/api/api-client';
import { endpoint } from '../../core/identity/endpoints';

export { type DemoSession } from './demo-storage';

/**
 * The live demo (packages/shared/src/api/demo.ts): `POST /demo/sessions` creates a temporary
 * seeded workspace and signs the visitor in as its Admin (login cookies); `GET /demo/session`
 * reports its expiry, AI budget, writes left and the emails it simulated (404 when the
 * signed-in account is not a demo account).
 */
@Injectable({ providedIn: 'root' })
export class DemoApi {
  private readonly api = inject(ApiClient);

  start(): Observable<DemoSessionResponse> {
    return this.api.post(endpoint('createDemoSession'), {}, demoSessionResponseSchema);
  }

  status(): Observable<DemoStatusResponse> {
    return this.api.get(endpoint('getDemoSession'), demoStatusResponseSchema);
  }
}
