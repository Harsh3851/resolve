import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { filter } from 'rxjs';
import { type Permission, ROLES, ROLE_PERMISSIONS } from '@resolve/shared';
import { AuthService } from '../../core/identity/auth.service';
import { reachableWithoutWorkspace } from '../../core/identity/guards';
import { ROLE_LABELS } from '../../core/identity/roles';
import { IconComponent } from '../../ui/icon/icon.component';
import { type IconName } from '../../ui/icon/icons';

interface SettingsLink {
  readonly path: string;
  readonly label: string;
  readonly icon: IconName;
  readonly permission?: Permission;
}

/** Lowest role that has a permission, for "Requires Admin" hints. */
function minimumRole(permission: Permission): string {
  const roles = [...ROLES].reverse().filter((r) => ROLE_PERMISSIONS[r].has(permission));
  return roles[0] ? ROLE_LABELS[roles[0]] : 'Owner';
}

@Component({
  selector: 'rs-settings-layout',
  imports: [RouterLink, RouterLinkActive, RouterOutlet, IconComponent],
  template: `
    <div class="layout">
      <nav class="subnav" aria-label="Settings">
        <p class="group">Account</p>
        @for (link of accountLinks(); track link.path) {
          <a
            class="item"
            [routerLink]="link.path"
            routerLinkActive="active"
            ariaCurrentWhenActive="page"
          >
            <rs-icon [name]="link.icon" />
            <span>{{ link.label }}</span>
          </a>
        }
        @if (!hasWorkspace()) {
          <!-- No workspace (the only one was deleted or left): nothing to configure but the
               account; the way forward is a new workspace. -->
          <p class="group">Workspace</p>
          <a class="item" routerLink="/workspaces/new" data-testid="settings-create-workspace">
            <rs-icon name="plus" />
            <span>Create a workspace</span>
          </a>
        } @else {
          <p class="group" [title]="workspaceName()">{{ workspaceName() }}</p>
        }
        @for (link of workspaceLinks(); track link.path) {
          <a
            class="item"
            [routerLink]="link.path"
            routerLinkActive="active"
            ariaCurrentWhenActive="page"
            [attr.data-settings]="link.path"
          >
            <rs-icon [name]="link.icon" />
            <span>{{ link.label }}</span>
            @if (link.locked) {
              <span class="lock" [title]="link.lockText">
                <rs-icon name="key-round" [size]="12" />
                <span class="rs-visually-hidden">({{ link.lockText }})</span>
              </span>
            }
          </a>
        }
      </nav>
      <div class="content">
        <router-outlet />
      </div>
    </div>
  `,
  styleUrl: './settings-layout.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SettingsLayoutComponent {
  private readonly auth = inject(AuthService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  constructor() {
    // Narrow screens show the sections as one sideways-scrolling row: keep the current one in
    // view (it can sit past the right edge, e.g. Held mail at 375 px).
    const reveal = (): void => {
      afterNextRender(
        () => {
          const active = this.host.nativeElement.querySelector<HTMLElement>('.subnav .active');
          active?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        },
        { injector: this.injector },
      );
    };
    reveal();
    inject(Router)
      .events.pipe(
        filter((e) => e instanceof NavigationEnd),
        takeUntilDestroyed(),
      )
      .subscribe(reveal);
  }

  private readonly allAccountLinks: readonly SettingsLink[] = [
    { path: 'account', label: 'Account and security', icon: 'shield-check' },
    { path: 'preferences', label: 'Preferences', icon: 'palette' },
  ];

  protected readonly hasWorkspace = computed(() => this.auth.workspaces().length > 0);

  /** Without a workspace only the pages the auth guard lets through are listed. */
  protected readonly accountLinks = computed(() =>
    this.hasWorkspace()
      ? this.allAccountLinks
      : this.allAccountLinks.filter((l) => reachableWithoutWorkspace(`/settings/${l.path}`)),
  );

  private readonly links: readonly SettingsLink[] = [
    { path: 'workspace', label: 'General', icon: 'settings', permission: 'workspace.read' },
    { path: 'members', label: 'Members', icon: 'users', permission: 'members.read' },
    { path: 'invites', label: 'Invitations', icon: 'mail', permission: 'members.invite' },
    { path: 'channels', label: 'Email channels', icon: 'inbox', permission: 'channels.manage' },
    { path: 'widget', label: 'Chat widget', icon: 'messages', permission: 'channels.manage' },
    { path: 'quarantine', label: 'Held mail', icon: 'archive', permission: 'channels.manage' },
    { path: 'sla', label: 'SLA policies', icon: 'timer', permission: 'workspace.read' },
    { path: 'ai', label: 'AI', icon: 'sparkles', permission: 'ai.configure' },
    { path: 'api-keys', label: 'API keys', icon: 'key-round', permission: 'apiKeys.manage' },
    { path: 'webhooks', label: 'Webhooks', icon: 'webhook', permission: 'webhooks.manage' },
    { path: 'audit', label: 'Audit log', icon: 'list-checks', permission: 'audit.read' },
    { path: 'ai-calls', label: 'AI call log', icon: 'bot', permission: 'audit.read' },
    { path: 'danger', label: 'Leave or delete', icon: 'triangle-alert' },
  ];

  protected readonly workspaceName = computed(
    () => this.auth.activeWorkspace()?.name ?? 'Workspace',
  );

  protected readonly workspaceLinks = computed(() => {
    if (!this.hasWorkspace()) return [];
    this.auth.role();
    return this.links.map((l) => {
      const locked = l.permission ? !this.auth.can(l.permission) : false;
      return {
        ...l,
        locked,
        lockText: l.permission ? `requires ${minimumRole(l.permission)}` : '',
      };
    });
  });
}
