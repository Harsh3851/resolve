import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { MatTooltip } from '@angular/material/tooltip';
import { RouterLink, RouterLinkActive } from '@angular/router';
import { ApiStatusService } from '../../core/api-status/api-status.service';
import { ShortcutPreferencesService } from '../../core/shortcuts/shortcut-preferences.service';
import { BrandMarkComponent } from '../../ui/brand/brand-mark.component';
import { IconButtonDirective } from '../../ui/button/button.directive';
import { IconComponent } from '../../ui/icon/icon.component';
import { KbdComponent } from '../../ui/kbd/kbd.component';
import {
  GROUP_LABELS,
  type NavAlert,
  type NavCounts,
  type NavItem,
  navItemsFor,
} from '../navigation';
import { NavAlertComponent } from './nav-alert.component';
import {
  type WorkspaceSummary,
  WorkspaceSwitcherComponent,
} from '../workspace-switcher/workspace-switcher.component';
import { type SessionUser, UserMenuComponent, type UserMenuAction } from './user-menu.component';

@Component({
  selector: 'rs-sidebar',
  imports: [
    RouterLink,
    RouterLinkActive,
    MatTooltip,
    BrandMarkComponent,
    IconButtonDirective,
    IconComponent,
    KbdComponent,
    NavAlertComponent,
    WorkspaceSwitcherComponent,
    UserMenuComponent,
  ],
  templateUrl: './sidebar.component.html',
  styleUrl: './sidebar.component.scss',
  host: {
    '[class.collapsed]': 'collapsed()',
    '[class.mobile]': 'mobile()',
  },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SidebarComponent {
  readonly collapsed = input(false);
  readonly mobile = input(false);
  readonly counts = input<NavCounts>({});
  /** Unread notifications on the Inbox item (ADR-0024); null before the centre loads. */
  readonly alert = input<NavAlert | null>(null);
  readonly workspace = input<WorkspaceSummary | null>(null);
  readonly workspaces = input<readonly WorkspaceSummary[]>([]);
  readonly user = input<SessionUser | null>(null);
  /**
   * False for someone with no workspace: the sidebar then offers only what still works (their
   * account, creating a workspace, the legal pages and signing out).
   */
  readonly hasWorkspace = input(true);

  readonly closeDrawer = output();
  readonly navigated = output();
  readonly switchWorkspace = output<string>();
  readonly userAction = output<UserMenuAction>();

  protected readonly apiStatus = inject(ApiStatusService).status;
  protected readonly singleKey = inject(ShortcutPreferencesService).singleKeyEnabled;

  protected readonly groups = computed(() => {
    const groups: { id: NavItem['group']; label: string; items: NavItem[] }[] = [];
    for (const item of navItemsFor(this.hasWorkspace())) {
      let g = groups.find((x) => x.id === item.group);
      if (!g) {
        g = { id: item.group, label: GROUP_LABELS[item.group], items: [] };
        groups.push(g);
      }
      g.items.push(item);
    }
    return groups;
  });

  /** The brand links home: the inbox, or the account page when there is no workspace. */
  protected readonly home = computed(() => (this.hasWorkspace() ? '/inbox' : '/settings/account'));

  protected readonly apiLabel = computed(() => {
    const s = this.apiStatus();
    switch (s.state) {
      case 'checking':
        return 'Checking API';
      case 'online':
        return `API online · v${s.health.version}`;
      case 'offline':
        return 'API unreachable';
    }
  });

  /** The collapsed rail names items by aria-label, so the unread count goes there too. */
  protected railLabel(item: NavItem): string {
    const unread = item.id === 'inbox' ? (this.alert()?.unread ?? 0) : 0;
    return unread > 0 ? `${item.label}, ${String(unread)} unread notifications` : item.label;
  }

  protected countFor(item: NavItem): number | null {
    const n = this.counts()[item.id];
    return n !== undefined && n > 0 ? n : null;
  }
}
