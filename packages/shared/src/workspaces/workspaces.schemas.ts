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

/**
 * Storage tier of a workspace (release security RS-H2): demo workspaces and workspaces whose
 * owners have not verified an email get a small allowance; a verified owner gets the full one.
 */
export const storageTierSchema = z.enum(['demo', 'unverified', 'verified']);
export type StorageTier = z.infer<typeof storageTierSchema>;

/**
 * Platform storage state, coarse on purpose (no platform byte counts are exposed):
 * - `normal`: every workspace may store within its own allowance;
 * - `restricted`: the database is near its limit; only verified workspaces may store new
 *   content, and no new workspaces or sign-ups are accepted;
 * - `read_only`: no new content is accepted until space is freed.
 */
export const platformStorageStateSchema = z.enum(['normal', 'restricted', 'read_only']);
export type PlatformStorageState = z.infer<typeof platformStorageStateSchema>;

/** GET /workspaces/:workspaceId/storage (owners and admins). */
export const workspaceStorageSchema = z.object({
  workspace: z.object({
    /** Bytes this workspace holds, as charged by the ledger (recounted daily). */
    usedBytes: z.number().int().nonnegative(),
    /** The workspace's own allowance (its tier). */
    quotaBytes: z.number().int().nonnegative(),
    tier: storageTierSchema,
  }),
  /**
   * The aggregate allowance of the account that is charged for this workspace (its accountable
   * owner) across every workspace that account owns. Shown only to that owner; null for other
   * callers (their own numbers are not theirs to see) and for demo workspaces.
   */
  owner: z
    .object({
      usedBytes: z.number().int().nonnegative(),
      quotaBytes: z.number().int().nonnegative(),
      /** Workspaces with content charged to this account, soft-deleted ones until purge (all share `quotaBytes`). */
      workspaces: z.number().int().nonnegative(),
    })
    .nullable(),
  /**
   * Bytes this workspace can still store now, 0 while the platform refuses its writes. For the
   * charged owner the smaller of the workspace's and their aggregate's remaining allowance; for
   * anyone else the workspace's own (the owner's aggregate stays private).
   */
  availableBytes: z.number().int().nonnegative(),
  platform: z.object({
    state: platformStorageStateSchema,
    /** Whether this workspace may store new content at the current platform state. */
    writesAllowed: z.boolean(),
  }),
  /** When the ledger was last recounted from the stored data (null: not yet). */
  reconciledAt: isoDateTimeSchema.nullable(),
});
export type WorkspaceStorage = z.infer<typeof workspaceStorageSchema>;
