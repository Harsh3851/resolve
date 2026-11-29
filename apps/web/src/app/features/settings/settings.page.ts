import { ChangeDetectionStrategy, Component, inject, input, linkedSignal } from '@angular/core';
import { ShortcutPreferencesService } from '../../core/shortcuts/shortcut-preferences.service';
import { type ThemePreference, ThemeService } from '../../core/theme/theme.service';
import { ShellStateService } from '../../shell/shell-state.service';
import { NAV_ITEMS } from '../../shell/navigation';
import { CardComponent } from '../../ui/card/card.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { type IconName } from '../../ui/icon/icons';
import { KbdComponent } from '../../ui/kbd/kbd.component';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { TabComponent, TabsComponent } from '../../ui/tabs/tabs.component';

@Component({
  selector: 'rs-settings-page',
  imports: [
    CardComponent,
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
  protected readonly shortcutPrefs = inject(ShortcutPreferencesService);
  /** `?section=workspace` deep-links a tab (bound by withComponentInputBinding). */
  readonly section = input<string>();
  protected readonly tab = linkedSignal<string | null>(() => this.section() ?? 'appearance');

  protected readonly themes: readonly { id: ThemePreference; label: string; icon: IconName }[] = [
    { id: 'light', label: 'Light', icon: 'sun' },
    { id: 'dark', label: 'Dark', icon: 'moon' },
    { id: 'system', label: 'System', icon: 'monitor' },
  ];

  protected readonly shortcuts: readonly { keys: string; label: string; singleKey: boolean }[] = [
    { keys: 'Mod+K', label: 'Open the command palette', singleKey: false },
    { keys: '/', label: 'Search or jump to', singleKey: true },
    { keys: '[', label: 'Collapse or expand the sidebar', singleKey: true },
    ...NAV_ITEMS.filter((i) => i.shortcut).map((i) => ({
      keys: i.shortcut ?? '',
      label: `Go to ${i.label}`,
      singleKey: true,
    })),
    { keys: 'Escape', label: 'Close dialogs, menus and the mobile navigation', singleKey: false },
  ];
}
