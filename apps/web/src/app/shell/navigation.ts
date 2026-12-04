import { DEV_TOOLS_ENABLED } from '../dev-routes';
import { type IconName } from '../ui/icon/icons';

export type NavId =
  | 'inbox'
  | 'knowledge'
  | 'analytics'
  | 'settings'
  | 'design-system'
  | 'account'
  | 'create-workspace';

export interface NavItem {
  readonly id: NavId;
  readonly label: string;
  readonly icon: IconName;
  readonly path: string;
  /** Two-key "go to" sequence, e.g. "G I". */
  readonly shortcut: string | null;
  readonly group: 'workspace' | 'configure' | 'develop' | 'no-workspace';
  readonly keywords: readonly string[];
}

export const GROUP_LABELS: Record<NavItem['group'], string> = {
  workspace: 'Workspace',
  configure: 'Configure',
  develop: 'Develop',
  'no-workspace': 'No workspace',
};

/** Badge counts per nav item, fed by the realtime layer from Phase 3. Absent = no badge. */
export type NavCounts = Partial<Record<NavId, number>>;

/** The Inbox's red dot: unread notifications, and a key that changes on each real arrival. */
export interface NavAlert {
  readonly unread: number;
  readonly pulse: number;
}

const ITEMS: readonly NavItem[] = [
  {
    id: 'inbox',
    label: 'Inbox',
    icon: 'inbox',
    path: '/inbox',
    shortcut: 'G I',
    group: 'workspace',
    keywords: ['tickets', 'conversations', 'queue'],
  },
  {
    id: 'knowledge',
    label: 'Knowledge',
    icon: 'book-open',
    path: '/knowledge',
    shortcut: 'G K',
    group: 'workspace',
    keywords: ['articles', 'docs', 'kb', 'sources'],
  },
  {
    id: 'analytics',
    label: 'Analytics',
    icon: 'chart-column',
    path: '/analytics',
    shortcut: 'G A',
    group: 'workspace',
    keywords: ['reports', 'metrics', 'sla', 'csat'],
  },
  {
    id: 'settings',
    label: 'Settings',
    icon: 'settings',
    path: '/settings',
    shortcut: 'G S',
    group: 'configure',
    keywords: ['workspace', 'members', 'channels', 'preferences'],
  },
  {
    id: 'design-system',
    label: 'Design system',
    icon: 'palette',
    path: '/design-system',
    shortcut: 'G D',
    group: 'develop',
    keywords: ['components', 'tokens', 'gallery'],
  },
];

export const NAV_ITEMS: readonly NavItem[] = ITEMS.filter(
  (i) => i.group !== 'develop' || DEV_TOOLS_ENABLED,
);

/**
 * Everything the shell links to for someone with no workspace (they left or deleted their last
 * one): their account, and a way to start again. Every other page works on a workspace, and the
 * auth guard sends it to workspace creation, so linking to it would be a dead link.
 */
export const NO_WORKSPACE_NAV_ITEMS: readonly NavItem[] = [
  {
    id: 'account',
    label: 'Account',
    icon: 'user',
    path: '/settings/account',
    shortcut: null,
    group: 'no-workspace',
    keywords: ['password', 'sessions', 'security', 'delete'],
  },
  {
    id: 'create-workspace',
    label: 'Create a workspace',
    icon: 'plus',
    path: '/workspaces/new',
    shortcut: null,
    group: 'no-workspace',
    keywords: ['workspace', 'new', 'team'],
  },
];

/** The navigation for the session: the full set in a workspace, the short one without. */
export function navItemsFor(hasWorkspace: boolean): readonly NavItem[] {
  return hasWorkspace ? NAV_ITEMS : NO_WORKSPACE_NAV_ITEMS;
}
