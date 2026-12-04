import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { type ThemePreference, ThemeService } from '../../core/theme/theme.service';
import { IconButtonDirective } from '../../ui/button/button.directive';
import { IconComponent } from '../../ui/icon/icon.component';
import { type IconName } from '../../ui/icon/icons';
import { KbdComponent } from '../../ui/kbd/kbd.component';
import { MenuComponent, type MenuItem } from '../../ui/menu/menu.component';
import type { NotificationCentre } from '../../features/notifications/notification-centre';
import { NotificationBellComponent } from '../../features/notifications/notification-bell.component';

const THEME_ICON: Record<'light' | 'dark', IconName> = { light: 'sun', dark: 'moon' };

@Component({
  selector: 'rs-topbar',
  imports: [
    IconButtonDirective,
    IconComponent,
    KbdComponent,
    MenuComponent,
    NotificationBellComponent,
  ],
  template: `
    <button
      type="button"
      rsIconButton
      class="toggle"
      [label]="toggleLabel()"
      [attr.aria-expanded]="mobile() ? drawerOpen() : !collapsed()"
      aria-controls="rs-sidebar"
      data-testid="sidebar-toggle"
      (click)="toggleSidebar.emit()"
    >
      <rs-icon [name]="mobile() ? 'menu' : collapsed() ? 'panel-left-open' : 'panel-left-close'" />
    </button>

    @if (title()) {
      <nav class="crumbs" aria-label="Breadcrumb">
        <ol>
          @if (section()) {
            <li class="crumb-section">{{ section() }}</li>
          }
          <li aria-current="page">{{ title() }}</li>
        </ol>
      </nav>
    }

    <button
      type="button"
      class="search"
      data-testid="search-trigger"
      aria-haspopup="dialog"
      aria-keyshortcuts="Control+K Meta+K"
      (click)="openPalette.emit()"
    >
      <rs-icon name="search" />
      <span class="search-label">Search or jump to…</span>
      <rs-kbd class="search-kbd" keys="Mod+K" />
    </button>

    <div class="end">
      @if (notifications(); as centre) {
        <!-- Its own chunk: the overlay and the list stay out of the initial bundle. -->
        @defer (on immediate) {
          <rs-notification-bell [centre]="centre" />
        }
      }
      <rs-menu
        variant="ghost"
        [iconOnly]="true"
        [icon]="themeIcon()"
        ariaLabel="Theme"
        header="Theme"
        align="before"
        data-testid="theme-menu"
        [items]="themeItems()"
        (selected)="theme.setPreference($event)"
      />
    </div>
  `,
  styleUrl: './topbar.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TopbarComponent {
  readonly title = input<string | null>(null);
  readonly section = input<string | null>(null);
  readonly collapsed = input(false);
  readonly mobile = input(false);
  readonly drawerOpen = input(false);
  /** The member's notification centre, once the shell has loaded it. */
  readonly notifications = input<NotificationCentre | null>(null);
  readonly toggleSidebar = output();
  readonly openPalette = output();

  protected readonly theme = inject(ThemeService);

  protected readonly toggleLabel = computed(() => {
    if (this.mobile()) return this.drawerOpen() ? 'Close navigation' : 'Open navigation';
    return this.collapsed() ? 'Expand sidebar' : 'Collapse sidebar';
  });

  protected readonly themeIcon = computed(() => THEME_ICON[this.theme.resolved()]);

  protected readonly themeItems = computed<MenuItem<ThemePreference>[]>(() => {
    const pref = this.theme.preference();
    return [
      { id: 'light', label: 'Light', icon: 'sun', checked: pref === 'light' },
      { id: 'dark', label: 'Dark', icon: 'moon', checked: pref === 'dark' },
      { id: 'system', label: 'System', icon: 'monitor', checked: pref === 'system' },
    ];
  });
}
