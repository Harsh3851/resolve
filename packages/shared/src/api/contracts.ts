import type * as z from 'zod';
import {
  changePasswordRequestSchema,
  deleteAccountRequestSchema,
  forgotPasswordRequestSchema,
  loginRequestSchema,
  meResponseSchema,
  resetPasswordRequestSchema,
  sessionIdParamsSchema,
  sessionListResponseSchema,
  sessionResponseSchema,
  signupRequestSchema,
  updateProfileRequestSchema,
  updateProfileResponseSchema,
  verifyEmailRequestSchema,
} from '../auth/auth.schemas.js';
import type { Permission } from '../auth/rbac.js';
import { AI_CONTRACTS } from './ai.js';
import { DEMO_CONTRACTS } from './demo.js';
import { KB_CONTRACTS } from './knowledge.js';
import { NOTIFICATION_CONTRACTS } from './notifications.js';
import { auditLogQuerySchema, auditLogResponseSchema } from '../audit/audit.schemas.js';
import { acceptedResponseSchema, listPageQuerySchema } from '../common/primitives.js';
import { INTEGRATIONS_CONTRACTS } from './integrations.js';
import { TICKETING_CONTRACTS } from './ticket-contracts.js';
import { WIDGET_CONTRACTS } from './widget.js';
import {
  apiKeyListResponseSchema,
  apiKeyParamsSchema,
  createApiKeyRequestSchema,
  createApiKeyResponseSchema,
} from '../workspaces/api-keys.schemas.js';
import {
  acceptInviteNewUserRequestSchema,
  createInviteRequestSchema,
  createWorkspaceRequestSchema,
  deleteWorkspaceRequestSchema,
  inviteListResponseSchema,
  inviteParamsSchema,
  invitePreviewResponseSchema,
  inviteSchema,
  inviteTokenRequestSchema,
  memberListResponseSchema,
  memberParamsSchema,
  memberSchema,
  transferOwnershipRequestSchema,
  updateMemberRoleRequestSchema,
  updateWorkspaceRequestSchema,
  workspaceListResponseSchema,
  workspaceParamsSchema,
  workspaceSchema,
  workspaceStorageSchema,
  workspaceWithRoleSchema,
} from '../workspaces/workspaces.schemas.js';

/**
 * How a route authenticates:
 * - `none`: public (rate limited per IP).
 * - `bearer`: `Authorization: Bearer <access JWT>`.
 * - `bearerOrApiKey`: access JWT, or a workspace API key (`Bearer rs_sk_...`) whose scopes
 *   include the route permission.
 * - `refreshCookie`: `__Secure-rs_rt` cookie + `X-CSRF-Token` header + allowlisted `Origin`.
 * - `widgetKey`: public widget route; publishable key `rs_pk_...` + an allowed `Origin`.
 * - `widgetVisitor`: public widget route; `Authorization: Bearer <visitor token>` + its `Origin`.
 */
export type AuthMode =
  'none' | 'bearer' | 'bearerOrApiKey' | 'refreshCookie' | 'widgetKey' | 'widgetVisitor';
export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';

export interface ApiContract {
  readonly operationId: string;
  readonly method: HttpMethod;
  /** Express-style path from the server root, e.g. `/api/v1/workspaces/:workspaceId`. */
  readonly path: string;
  readonly summary: string;
  readonly tag:
    | 'auth'
    | 'workspaces'
    | 'members'
    | 'invites'
    | 'api-keys'
    | 'audit'
    | 'kb'
    | 'tickets'
    | 'sla'
    | 'channels'
    | 'realtime'
    | 'inbound'
    | 'ai'
    | 'widget'
    | 'webhooks'
    | 'analytics'
    | 'ops'
    | 'demo'
    | 'notifications';
  readonly auth: AuthMode;
  /** Workspace permission required (workspace-scoped routes only). */
  readonly permission?: Permission;
  readonly params?: z.ZodType;
  readonly query?: z.ZodType;
  readonly body?: z.ZodType;
  /**
   * The request is multipart/form-data with one file part named `field` (at most `maxBytes`);
   * `body` then describes the text fields.
   */
  readonly upload?: { readonly field: string; readonly maxBytes: number };
  /** Success responses: status -> body schema, or null for an empty body. */
  readonly responses: Readonly<Record<number, z.ZodType | null>>;
  /** Error statuses specific to this route, beyond the ones implied by auth/validation. */
  readonly errors?: readonly number[];
  /** The 200 response is a stream of this media type (SSE, CSV, a file) instead of JSON. */
  readonly stream?: 'text/event-stream' | 'text/csv' | 'application/octet-stream';
  /** The route reads the unparsed body itself (signed webhooks); accepted media types. */
  readonly rawBody?: readonly string[];
}

function contract<const C extends ApiContract>(c: C): C {
  return c;
}

const V1 = '/api/v1';
const WS = `${V1}/workspaces/:workspaceId`;

/** Every HTTP operation of the API. The routers and the OpenAPI document both read this. */
export const CONTRACTS = {
  signup: contract({
    operationId: 'signup',
    method: 'post',
    path: `${V1}/auth/signup`,
    summary:
      'Create an account and its first workspace (caller becomes Owner). Always 202, so it never reveals whether the email is registered; a verification email (or an "account exists" notice) is sent.',
    tag: 'auth',
    auth: 'none',
    body: signupRequestSchema,
    responses: { 202: acceptedResponseSchema },
  }),
  login: contract({
    operationId: 'login',
    method: 'post',
    path: `${V1}/auth/login`,
    summary:
      'Sign in with email and password. Sets the refresh and CSRF cookies. Unknown email, wrong password and disabled account give the same 401 INVALID_CREDENTIALS.',
    tag: 'auth',
    auth: 'none',
    body: loginRequestSchema,
    responses: { 200: sessionResponseSchema },
  }),
  refresh: contract({
    operationId: 'refreshSession',
    method: 'post',
    path: `${V1}/auth/refresh`,
    summary:
      'Rotate the refresh token and issue a new access token. Reusing a rotated token revokes the whole session family.',
    tag: 'auth',
    auth: 'refreshCookie',
    responses: { 200: sessionResponseSchema },
  }),
  logout: contract({
    operationId: 'logout',
    method: 'post',
    path: `${V1}/auth/logout`,
    summary: 'Revoke the current session family and clear the cookies.',
    tag: 'auth',
    auth: 'refreshCookie',
    responses: { 204: null },
  }),
  logoutAll: contract({
    operationId: 'logoutAll',
    method: 'post',
    path: `${V1}/auth/logout-all`,
    summary: 'Sign out everywhere: revoke every session family of the caller.',
    tag: 'auth',
    auth: 'bearer',
    responses: { 204: null },
  }),
  me: contract({
    operationId: 'getMe',
    method: 'get',
    path: `${V1}/auth/me`,
    summary: 'The signed-in user and their workspaces.',
    tag: 'auth',
    auth: 'bearer',
    responses: { 200: meResponseSchema },
  }),
  updateMe: contract({
    operationId: 'updateMe',
    method: 'patch',
    path: `${V1}/auth/me`,
    summary:
      "Change the caller's display name (1-80 characters, at least one letter or digit). Members lists and open dashboards show the new name; the change is audited.",
    tag: 'auth',
    auth: 'bearer',
    body: updateProfileRequestSchema,
    responses: { 200: updateProfileResponseSchema },
  }),
  verifyEmail: contract({
    operationId: 'verifyEmail',
    method: 'post',
    path: `${V1}/auth/email/verify`,
    summary: 'Confirm an email address with the single-use token from the verification email.',
    tag: 'auth',
    auth: 'none',
    body: verifyEmailRequestSchema,
    responses: { 204: null },
  }),
  resendVerification: contract({
    operationId: 'resendVerificationEmail',
    method: 'post',
    path: `${V1}/auth/email/verify/resend`,
    summary: 'Send a new verification email (previous verification links stop working).',
    tag: 'auth',
    auth: 'bearer',
    responses: { 202: acceptedResponseSchema },
    errors: [503],
  }),
  forgotPassword: contract({
    operationId: 'forgotPassword',
    method: 'post',
    path: `${V1}/auth/password/forgot`,
    summary: 'Request a password reset email. Always 202 (no account enumeration).',
    tag: 'auth',
    auth: 'none',
    body: forgotPasswordRequestSchema,
    responses: { 202: acceptedResponseSchema },
  }),
  resetPassword: contract({
    operationId: 'resetPassword',
    method: 'post',
    path: `${V1}/auth/password/reset`,
    summary:
      'Set a new password with the single-use reset token (30 min). Revokes every session of the user.',
    tag: 'auth',
    auth: 'none',
    body: resetPasswordRequestSchema,
    responses: { 204: null },
  }),
  changePassword: contract({
    operationId: 'changePassword',
    method: 'post',
    path: `${V1}/auth/password/change`,
    summary:
      'Change the password (needs the current one). Every other session of the user is revoked.',
    tag: 'auth',
    auth: 'bearer',
    body: changePasswordRequestSchema,
    responses: { 204: null },
  }),
  deleteAccount: contract({
    operationId: 'deleteAccount',
    method: 'delete',
    path: `${V1}/auth/me`,
    summary:
      'Delete the caller’s account (typed email + password). Workspaces where the caller is the only member are deleted and purged after 30 days; a sole owner of a shared workspace must transfer ownership first (409 LAST_OWNER).',
    tag: 'auth',
    auth: 'bearer',
    body: deleteAccountRequestSchema,
    responses: { 204: null },
    errors: [409],
  }),
  listSessions: contract({
    operationId: 'listSessions',
    method: 'get',
    path: `${V1}/auth/sessions`,
    summary: "The caller's active sessions (one per signed-in device).",
    tag: 'auth',
    auth: 'bearer',
    responses: { 200: sessionListResponseSchema },
  }),
  revokeSession: contract({
    operationId: 'revokeSession',
    method: 'delete',
    path: `${V1}/auth/sessions/:sessionId`,
    summary: 'Revoke one of the caller’s sessions.',
    tag: 'auth',
    auth: 'bearer',
    params: sessionIdParamsSchema,
    responses: { 204: null },
    errors: [404],
  }),

  listWorkspaces: contract({
    operationId: 'listWorkspaces',
    method: 'get',
    path: `${V1}/workspaces`,
    summary: 'Workspaces the caller belongs to, with their role.',
    tag: 'workspaces',
    auth: 'bearer',
    responses: { 200: workspaceListResponseSchema },
  }),
  createWorkspace: contract({
    operationId: 'createWorkspace',
    method: 'post',
    path: `${V1}/workspaces`,
    summary: 'Create a workspace; the caller becomes its Owner.',
    tag: 'workspaces',
    auth: 'bearer',
    body: createWorkspaceRequestSchema,
    responses: { 201: workspaceWithRoleSchema },
    errors: [409],
  }),
  getWorkspace: contract({
    operationId: 'getWorkspace',
    method: 'get',
    path: WS,
    summary: 'Workspace details.',
    tag: 'workspaces',
    auth: 'bearerOrApiKey',
    permission: 'workspace.read',
    params: workspaceParamsSchema,
    responses: { 200: workspaceSchema },
  }),
  updateWorkspace: contract({
    operationId: 'updateWorkspace',
    method: 'patch',
    path: WS,
    summary: 'Rename the workspace and/or change its slug.',
    tag: 'workspaces',
    auth: 'bearer',
    permission: 'workspace.update',
    params: workspaceParamsSchema,
    body: updateWorkspaceRequestSchema,
    responses: { 200: workspaceSchema },
    errors: [409],
  }),
  deleteWorkspace: contract({
    operationId: 'deleteWorkspace',
    method: 'delete',
    path: WS,
    summary:
      'Delete the workspace (Owner only; requires the typed slug and the password). Soft delete; data is purged by a background job.',
    tag: 'workspaces',
    auth: 'bearer',
    permission: 'workspace.delete',
    params: workspaceParamsSchema,
    body: deleteWorkspaceRequestSchema,
    responses: { 204: null },
  }),
  switchWorkspace: contract({
    operationId: 'switchWorkspace',
    method: 'post',
    path: `${WS}/switch`,
    summary: 'Make this the caller’s active workspace (remembered as lastWorkspaceId).',
    tag: 'workspaces',
    auth: 'bearer',
    permission: 'workspace.read',
    params: workspaceParamsSchema,
    responses: { 200: workspaceWithRoleSchema },
  }),
  getWorkspaceStorage: contract({
    operationId: 'getWorkspaceStorage',
    method: 'get',
    path: `${WS}/storage`,
    summary:
      'Storage used by the workspace against its allowance, the owner account aggregate (to that owner only) and the coarse platform state.',
    tag: 'workspaces',
    auth: 'bearer',
    permission: 'workspace.update',
    params: workspaceParamsSchema,
    responses: { 200: workspaceStorageSchema },
    errors: [503],
  }),
  transferOwnership: contract({
    operationId: 'transferOwnership',
    method: 'post',
    path: `${WS}/transfer-ownership`,
    summary:
      'Owner hands ownership to another member (needs the password); the caller becomes Admin.',
    tag: 'workspaces',
    auth: 'bearer',
    permission: 'workspace.delete',
    params: workspaceParamsSchema,
    body: transferOwnershipRequestSchema,
    responses: { 204: null },
  }),
  leaveWorkspace: contract({
    operationId: 'leaveWorkspace',
    method: 'post',
    path: `${WS}/leave`,
    summary: 'Leave the workspace. The last owner cannot leave.',
    tag: 'members',
    auth: 'bearer',
    permission: 'workspace.read',
    params: workspaceParamsSchema,
    responses: { 204: null },
    errors: [409],
  }),
  listMembers: contract({
    operationId: 'listMembers',
    method: 'get',
    path: `${WS}/members`,
    summary: 'Members of the workspace.',
    tag: 'members',
    auth: 'bearerOrApiKey',
    permission: 'members.read',
    params: workspaceParamsSchema,
    responses: { 200: memberListResponseSchema },
  }),
  updateMemberRole: contract({
    operationId: 'updateMemberRole',
    method: 'patch',
    path: `${WS}/members/:userId`,
    summary:
      'Change a member’s role. Both the current and the new role must be below the caller’s (owners excepted); nobody changes their own role; the last owner cannot be demoted.',
    tag: 'members',
    auth: 'bearer',
    permission: 'members.updateRole',
    params: memberParamsSchema,
    body: updateMemberRoleRequestSchema,
    responses: { 200: memberSchema },
    errors: [409],
  }),
  removeMember: contract({
    operationId: 'removeMember',
    method: 'delete',
    path: `${WS}/members/:userId`,
    summary:
      'Remove a member (roles below the caller’s; owners may remove anyone but the last owner).',
    tag: 'members',
    auth: 'bearer',
    permission: 'members.remove',
    params: memberParamsSchema,
    responses: { 204: null },
    errors: [409],
  }),
  listInvites: contract({
    operationId: 'listInvites',
    method: 'get',
    path: `${WS}/invites`,
    summary: 'Invites of the workspace, newest first, paged by `before` (keyset on the invite id).',
    tag: 'invites',
    auth: 'bearer',
    permission: 'members.invite',
    params: workspaceParamsSchema,
    query: listPageQuerySchema,
    responses: { 200: inviteListResponseSchema },
  }),
  createInvite: contract({
    operationId: 'createInvite',
    method: 'post',
    path: `${WS}/invites`,
    summary:
      'Invite an email address with a role below the caller’s (owners: any). Emails a single-use link valid 7 days; replaces a pending invite for the same email.',
    tag: 'invites',
    auth: 'bearer',
    permission: 'members.invite',
    params: workspaceParamsSchema,
    body: createInviteRequestSchema,
    responses: { 201: inviteSchema },
    errors: [409, 503],
  }),
  revokeInvite: contract({
    operationId: 'revokeInvite',
    method: 'delete',
    path: `${WS}/invites/:inviteId`,
    summary: 'Revoke a pending invite.',
    tag: 'invites',
    auth: 'bearer',
    permission: 'members.invite',
    params: inviteParamsSchema,
    responses: { 204: null },
  }),
  previewInvite: contract({
    operationId: 'previewInvite',
    method: 'post',
    path: `${V1}/invites/preview`,
    summary: 'Describe the invite behind a token (for the accept screen).',
    tag: 'invites',
    auth: 'none',
    body: inviteTokenRequestSchema,
    responses: { 200: invitePreviewResponseSchema },
  }),
  acceptInvite: contract({
    operationId: 'acceptInvite',
    method: 'post',
    path: `${V1}/invites/accept`,
    summary: 'Accept an invite as the signed-in user (the invite email must match).',
    tag: 'invites',
    auth: 'bearer',
    body: inviteTokenRequestSchema,
    responses: { 200: workspaceWithRoleSchema },
  }),
  acceptInviteNewUser: contract({
    operationId: 'acceptInviteNewUser',
    method: 'post',
    path: `${V1}/invites/accept-new`,
    summary:
      'Accept an invite by creating the account for the invited email, then sign in (sets the session cookies).',
    tag: 'invites',
    auth: 'none',
    body: acceptInviteNewUserRequestSchema,
    responses: { 201: sessionResponseSchema },
    errors: [409],
  }),
  listApiKeys: contract({
    operationId: 'listApiKeys',
    method: 'get',
    path: `${WS}/api-keys`,
    summary:
      'API keys of the workspace, newest first, paged by `before` (secrets are never returned).',
    tag: 'api-keys',
    auth: 'bearer',
    permission: 'apiKeys.manage',
    params: workspaceParamsSchema,
    query: listPageQuerySchema,
    responses: { 200: apiKeyListResponseSchema },
  }),
  createApiKey: contract({
    operationId: 'createApiKey',
    method: 'post',
    path: `${WS}/api-keys`,
    summary: 'Create a server API key. The secret is in this response only.',
    tag: 'api-keys',
    auth: 'bearer',
    permission: 'apiKeys.manage',
    params: workspaceParamsSchema,
    body: createApiKeyRequestSchema,
    responses: { 201: createApiKeyResponseSchema },
  }),
  revokeApiKey: contract({
    operationId: 'revokeApiKey',
    method: 'delete',
    path: `${WS}/api-keys/:keyId`,
    summary: 'Revoke an API key; it stops working immediately.',
    tag: 'api-keys',
    auth: 'bearer',
    permission: 'apiKeys.manage',
    params: apiKeyParamsSchema,
    responses: { 204: null },
  }),
  listAuditLogs: contract({
    operationId: 'listAuditLogs',
    method: 'get',
    path: `${WS}/audit-logs`,
    summary: 'Security audit log of the workspace, newest first.',
    tag: 'audit',
    auth: 'bearer',
    permission: 'audit.read',
    params: workspaceParamsSchema,
    query: auditLogQuerySchema,
    responses: { 200: auditLogResponseSchema },
  }),
  ...KB_CONTRACTS,
  ...TICKETING_CONTRACTS,
  ...AI_CONTRACTS,
  ...WIDGET_CONTRACTS,
  ...INTEGRATIONS_CONTRACTS,
  ...DEMO_CONTRACTS,
  ...NOTIFICATION_CONTRACTS,
} as const satisfies Record<string, ApiContract>;

export type ContractName = keyof typeof CONTRACTS;
