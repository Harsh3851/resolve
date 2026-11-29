import * as z from 'zod';
import { displayNameSchema, workspaceNameSchema } from '../auth/auth.schemas.js';
import { newPasswordSchema, presentedPasswordSchema } from '../auth/password-policy.js';
import { roleSchema } from '../auth/rbac.js';
import {
  emailLinkTokenSchema,
  emailSchema,
  isoDateTimeSchema,
  slugSchema,
  ulidSchema,
} from '../common/primitives.js';

export const workspaceSchema = z.object({
  id: ulidSchema,
  name: z.string(),
  slug: z.string(),
  plan: z.string(),
  createdAt: isoDateTimeSchema,
});
export type Workspace = z.infer<typeof workspaceSchema>;

/** A workspace together with the caller's role in it. */
export const workspaceWithRoleSchema = z.object({
  workspace: workspaceSchema,
  role: roleSchema,
});
export type WorkspaceWithRole = z.infer<typeof workspaceWithRoleSchema>;

export const workspaceListResponseSchema = z.object({
  workspaces: z.array(workspaceWithRoleSchema),
});
export type WorkspaceListResponse = z.infer<typeof workspaceListResponseSchema>;

export const workspaceParamsSchema = z.object({ workspaceId: ulidSchema });

export const createWorkspaceRequestSchema = z.object({
  name: workspaceNameSchema,
  slug: slugSchema.optional(),
});
export type CreateWorkspaceRequest = z.infer<typeof createWorkspaceRequestSchema>;

export const updateWorkspaceRequestSchema = z
  .object({ name: workspaceNameSchema.optional(), slug: slugSchema.optional() })
  .refine((v) => v.name !== undefined || v.slug !== undefined, 'provide name and/or slug');
export type UpdateWorkspaceRequest = z.infer<typeof updateWorkspaceRequestSchema>;

/** Deleting a workspace needs the typed slug and the owner's password. */
export const deleteWorkspaceRequestSchema = z.object({
  confirmSlug: z.string().min(1).max(64),
  password: presentedPasswordSchema,
});
export type DeleteWorkspaceRequest = z.infer<typeof deleteWorkspaceRequestSchema>;

export const memberSchema = z.object({
  userId: ulidSchema,
  email: z.string(),
  displayName: z.string(),
  role: roleSchema,
  emailVerified: z.boolean(),
  joinedAt: isoDateTimeSchema,
});
export type Member = z.infer<typeof memberSchema>;

export const memberListResponseSchema = z.object({ members: z.array(memberSchema) });
export type MemberListResponse = z.infer<typeof memberListResponseSchema>;

export const memberParamsSchema = z.object({ workspaceId: ulidSchema, userId: ulidSchema });

export const updateMemberRoleRequestSchema = z.object({ role: roleSchema });
export type UpdateMemberRoleRequest = z.infer<typeof updateMemberRoleRequestSchema>;

export const transferOwnershipRequestSchema = z.object({
  userId: ulidSchema,
  password: presentedPasswordSchema,
});
export type TransferOwnershipRequest = z.infer<typeof transferOwnershipRequestSchema>;

export const INVITE_STATUSES = ['pending', 'accepted', 'revoked', 'expired'] as const;

export const inviteSchema = z.object({
  id: ulidSchema,
  email: z.string(),
  role: roleSchema,
  status: z.enum(INVITE_STATUSES),
  invitedBy: ulidSchema.nullable(),
  expiresAt: isoDateTimeSchema,
  createdAt: isoDateTimeSchema,
});
export type Invite = z.infer<typeof inviteSchema>;

export const inviteListResponseSchema = z.object({
  invites: z.array(inviteSchema),
  /** Pass as `before` for the next page; null on the last page. */
  nextBefore: ulidSchema.nullable().optional(),
});
export type InviteListResponse = z.infer<typeof inviteListResponseSchema>;

export const inviteParamsSchema = z.object({ workspaceId: ulidSchema, inviteId: ulidSchema });

export const createInviteRequestSchema = z.object({ email: emailSchema, role: roleSchema });
export type CreateInviteRequest = z.infer<typeof createInviteRequestSchema>;

export const inviteTokenRequestSchema = z.object({ token: emailLinkTokenSchema });
export type InviteTokenRequest = z.infer<typeof inviteTokenRequestSchema>;

/** POST /invites/preview: what the token holder is invited to. */
export const invitePreviewResponseSchema = z.object({
  workspaceName: z.string(),
  role: roleSchema,
  email: z.string(),
  expiresAt: isoDateTimeSchema,
  /** True when an account exists for the invited email (sign in, then accept). */
  accountExists: z.boolean(),
});
export type InvitePreviewResponse = z.infer<typeof invitePreviewResponseSchema>;

/** POST /invites/accept-new: the invitee has no account yet. */
export const acceptInviteNewUserRequestSchema = z.object({
  token: emailLinkTokenSchema,
  displayName: displayNameSchema,
  password: newPasswordSchema,
});
export type AcceptInviteNewUserRequest = z.infer<typeof acceptInviteNewUserRequestSchema>;
