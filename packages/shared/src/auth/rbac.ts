import * as z from 'zod';

/**
 * Workspace roles, highest privilege first. End customers (widget/email) are not members
 * and never hold a dashboard role.
 */
export const ROLES = ['owner', 'admin', 'agent', 'viewer'] as const;
export const roleSchema = z.enum(ROLES);
export type Role = z.infer<typeof roleSchema>;

export const PERMISSIONS = [
  'workspace.read',
  'workspace.update',
  'workspace.delete',
  'billing.manage',
  'members.read',
  'members.invite',
  'members.updateRole',
  'members.remove',
  'apiKeys.manage',
  'channels.manage',
  'sla.manage',
  'tickets.read',
  'tickets.update',
  'tickets.assign',
  'tickets.delete',
  'messages.reply',
  'drafts.read',
  'drafts.approve',
  'agentActions.approve',
  'kb.read',
  'kb.write',
  'ai.configure',
  'tools.configure',
  'webhooks.manage',
  'analytics.read',
  'audit.read',
] as const;
export const permissionSchema = z.enum(PERMISSIONS);
export type Permission = z.infer<typeof permissionSchema>;

const VIEWER: readonly Permission[] = [
  'workspace.read',
  'members.read',
  'tickets.read',
  'drafts.read',
  'kb.read',
  'analytics.read',
];

const AGENT: readonly Permission[] = [
  ...VIEWER,
  'tickets.update',
  'tickets.assign',
  'messages.reply',
  'drafts.approve',
  'agentActions.approve',
];

const ADMIN: readonly Permission[] = [
  ...AGENT,
  'workspace.update',
  'members.invite',
  'members.updateRole',
  'members.remove',
  'apiKeys.manage',
  'channels.manage',
  'sla.manage',
  'tickets.delete',
  'kb.write',
  'ai.configure',
  'tools.configure',
  'webhooks.manage',
  'audit.read',
];

const OWNER: readonly Permission[] = [...ADMIN, 'workspace.delete', 'billing.manage'];

/** Single source of truth for the permission matrix (docs/ARCHITECTURE.md mirrors it). */
export const ROLE_PERMISSIONS: Readonly<Record<Role, ReadonlySet<Permission>>> = {
  owner: new Set(OWNER),
  admin: new Set(ADMIN),
  agent: new Set(AGENT),
  viewer: new Set(VIEWER),
};

const isRole = (value: unknown): value is Role =>
  typeof value === 'string' && (ROLES as readonly string[]).includes(value);

/** Deny-by-default: unknown roles (e.g. a corrupt database value) hold no permissions. */
export function hasPermission(role: string, permission: Permission): boolean {
  return isRole(role) && ROLE_PERMISSIONS[role].has(permission);
}

/** True when `role` ranks strictly below `actor` in the hierarchy. */
function below(actor: Role, role: Role): boolean {
  return ROLES.indexOf(role) > ROLES.indexOf(actor);
}

/**
 * Invites (no current role): an actor may grant only roles strictly below their own; an
 * owner may grant any role, including owner.
 */
export function canAssignRole(actor: string, target: string): boolean {
  if (!isRole(actor) || !isRole(target)) return false;
  if (actor === 'owner') return true;
  return hasPermission(actor, 'members.updateRole') && below(actor, target);
}

/**
 * Changing an existing member's role: both the member's CURRENT role and the NEW role must
 * be strictly below the actor (so an admin can neither promote to admin nor demote an
 * owner/admin). Owners may change any role. The last-owner invariant is enforced by the
 * members service, which knows how many owners remain.
 */
export function canChangeRole(actor: string, currentRole: string, newRole: string): boolean {
  if (!isRole(actor) || !isRole(currentRole) || !isRole(newRole)) return false;
  if (actor === 'owner') return true;
  return (
    hasPermission(actor, 'members.updateRole') && below(actor, currentRole) && below(actor, newRole)
  );
}

/**
 * Removing another member: owners may remove anyone (the members service still enforces the
 * last-owner invariant); others need `members.remove` and may remove only roles strictly
 * below their own, so an admin can never remove an owner or another admin.
 */
export function canRemoveMember(actor: string, targetRole: string): boolean {
  if (!isRole(actor) || !isRole(targetRole)) return false;
  if (actor === 'owner') return true;
  return hasPermission(actor, 'members.remove') && below(actor, targetRole);
}

/**
 * Permissions that a workspace API key may carry. Administrative permissions (members,
 * keys, workspace settings, deletion, billing, audit) are never grantable to a key.
 */
export const API_KEY_SCOPES = [
  'workspace.read',
  'members.read',
  'tickets.read',
  'tickets.update',
  'messages.reply',
  'kb.read',
  'kb.write',
  'analytics.read',
] as const satisfies readonly Permission[];
export const apiKeyScopeSchema = z.enum(API_KEY_SCOPES);
export type ApiKeyScope = z.infer<typeof apiKeyScopeSchema>;
