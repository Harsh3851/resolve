import { Injectable, inject } from '@angular/core';
import { isoDateTimeSchema, sessionResponseSchema } from '@resolve/shared';
import { type Observable } from 'rxjs';
import * as z from 'zod';
import { ApiClient } from '../../core/api/api-client';

export { type DemoSession } from './demo-storage';

/**
 * Proposed contract (PROGRESS "API asks", owned by the AI team), kept here until it lands in
 * the shared contracts:
 *
 *   POST /api/v1/demo/sessions   (no auth; body `{}`; per-IP and global limits)
 *   201 { session: SessionResponse, demo: { workspaceId, expiresAt } }
 *   404 not deployed · 429 RATE_LIMITED (Retry-After) · 503 no capacity
 *
 * The server seeds an ephemeral workspace (tickets, a public knowledge base, AI on with the
 * replay or live provider, the widget enabled), signs the visitor in as its owner exactly like
 * a login (refresh + CSRF cookies), and deletes it at `expiresAt`.
 */
export const DEMO_SESSIONS_URL = '/api/v1/demo/sessions';

export const demoSessionResponseSchema = z.object({
  session: sessionResponseSchema,
  demo: z.object({ workspaceId: z.string().min(1), expiresAt: isoDateTimeSchema }),
});
export type DemoSessionResponse = z.infer<typeof demoSessionResponseSchema>;

@Injectable({ providedIn: 'root' })
export class DemoApi {
  private readonly api = inject(ApiClient);

  start(): Observable<DemoSessionResponse> {
    return this.api.post(DEMO_SESSIONS_URL, {}, demoSessionResponseSchema);
  }
}
