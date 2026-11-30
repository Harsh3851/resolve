import type { Role } from '@resolve/shared';
import type { WorkspaceId } from '../infra/tenancy/context.js';

/** Request facts services may use (they never read `req`). */
export interface RequestMeta {
  requestId?: string;
  ip: string | null;
  userAgent: string | null;
  /** Set by login once the password has been checked: later errors count as failed attempts. */
  credentialChecked?: boolean;
}

export type Principal =
  | { kind: 'user'; userId: string; sessionId: string; emailVerified: boolean }
  | { kind: 'apiKey'; keyId: string; workspaceId: string; scopes: readonly string[] };

/** A request authenticated as a user (bearer access token). */
export interface UserContext {
  userId: string;
  sessionId: string;
  emailVerified: boolean;
  meta: RequestMeta;
}

/** A request inside a verified workspace (resolveTenant succeeded). */
export interface TenantContext {
  workspaceId: WorkspaceId;
  principal: Principal;
  /** The member's role; null for API-key principals. */
  role: Role | null;
  meta: RequestMeta;
}

/** The user behind a tenant context, or a 403 for API keys on user-only operations. */
export function actorUserId(ctx: TenantContext): string | null {
  return ctx.principal.kind === 'user' ? ctx.principal.userId : null;
}
