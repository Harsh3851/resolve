import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { type Permission, ROLES, ROLE_PERMISSIONS, type Role } from '@resolve/shared';
import { type ThemePreference, ThemeService } from '../../core/theme/theme.service';
import { ShellStateService } from '../../shell/shell-state.service';
import { NAV_ITEMS } from '../../shell/navigation';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { CardComponent } from '../../ui/card/card.component';
import { EmptyStateComponent } from '../../ui/empty-state/empty-state.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { type IconName } from '../../ui/icon/icons';
import { KbdComponent } from '../../ui/kbd/kbd.component';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { TabComponent, TabsComponent } from '../../ui/tabs/tabs.component';

interface WorkspaceArea {
  readonly id: string;
  readonly label: string;
  readonly icon: IconName;
  readonly heading: string;
  readonly text: string;
  readonly permission: Permission;
}

const ROLE_LABEL: Record<Role, string> = {
  owner: 'Owner',
  admin: 'Admin',
  agent: 'Agent',
  viewer: 'Viewer',
};

@Component({
  selector: 'rs-settings-page',
  imports: [
    BadgeComponent,
    CardComponent,
    EmptyStateComponent,
    IconComponent,
    KbdComponent,
    PageHeaderComponent,
    TabComponent,
    TabsComponent,
  ],
  templateUrl: './settings.page.html',
  styleUrl: './settings.page.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SettingsPageComponent {
  protected readonly theme = inject(ThemeService);
  protected readonly shell = inject(ShellStateService);
  protected readonly tab = signal<string | null>('appearance');

  protected readonly themes: readonly { id: ThemePreference; label: string; icon: IconName }[] = [
    { id: 'light', label: 'Light', icon: 'sun' },
    { id: 'dark', label: 'Dark', icon: 'moon' },
    { id: 'system', label: 'System', icon: 'monitor' },
  ];

  protected readonly shortcuts: readonly { keys: string; label: string }[] = [
    { keys: 'Mod+K', label: 'Open the command palette' },
    { keys: '/', label: 'Search or jump to' },
    { keys: '[', label: 'Collapse or expand the sidebar' },
    ...NAV_ITEMS.filter((i) => i.shortcut).map((i) => ({
      keys: i.shortcut ?? '',
      label: `Go to ${i.label}`,
    })),
    { keys: 'Escape', label: 'Close dialogs, menus and the mobile navigation' },
  ];

  protected readonly areas: readonly WorkspaceArea[] = [
    {
      id: 'members',
      label: 'Members',
      icon: 'users',
      heading: 'Members and roles',
      text: 'Invite teammates by email and give each one a role: owner, admin, agent or viewer.',
      permission: 'members.invite',
    },
    {
      id: 'channels',
      label: 'Channels',
      icon: 'mail',
      heading: 'Email and chat channels',
      text: 'Connect a support address for inbound email and configure the website chat widget.',
      permission: 'channels.manage',
    },
    {
      id: 'sla',
      label: 'SLA policies',
      icon: 'timer',
      heading: 'Response targets',
      text: 'Set first-response and resolution targets for each priority.',
      permission: 'sla.manage',
    },
    {
      id: 'ai',
      label: 'AI',
      icon: 'sparkles',
      heading: 'AI assistance',
      text: 'Turn auto-triage, reply drafts and tool suggestions on or off, and set tone and language.',
      permission: 'ai.configure',
    },
    {
      id: 'integrations',
      label: 'Integrations',
      icon: 'webhook',
      heading: 'Webhooks and tools',
      text: 'Send signed events to Slack or your CRM, and connect the order-status lookup tool.',
      permission: 'webhooks.manage',
    },
    {
      id: 'api-keys',
      label: 'API keys',
      icon: 'key-round',
      heading: 'API keys',
      text: 'Create a publishable key for the chat widget and server keys for your backend.',
      permission: 'apiKeys.manage',
    },
  ];

  /** Who can manage an area, straight from the shared RBAC matrix. */
  protected rolesFor(permission: Permission): string {
    return ROLES.filter((r) => ROLE_PERMISSIONS[r].has(permission))
      .map((r) => ROLE_LABEL[r])
      .join(' and ');
  }
}
