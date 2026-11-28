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

export function hasPermission(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}

/**
 * Role-assignment rule: an actor may grant or change only roles strictly below their own,
 * except an owner, who may also grant owner (ownership transfer / co-owner).
 */
export function canAssignRole(actor: Role, target: Role): boolean {
  if (actor === 'owner') return true;
  if (!hasPermission(actor, 'members.updateRole')) return false;
  return ROLES.indexOf(target) > ROLES.indexOf(actor);
}
