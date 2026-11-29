import { ROLES, type Role } from '@resolve/shared';

export const ROLE_LABELS: Record<Role, string> = {
  owner: 'Owner',
  admin: 'Admin',
  agent: 'Agent',
  viewer: 'Viewer',
};

export const ROLE_DESCRIPTIONS: Record<Role, string> = {
  owner: 'Everything, including billing, ownership and deleting the workspace.',
  admin: 'Manage members, channels, AI, integrations and API keys.',
  agent: 'Work tickets: reply, assign and approve AI drafts and actions.',
  viewer: 'Read tickets, knowledge and analytics.',
};

export const ROLE_ORDER: readonly Role[] = ROLES;
