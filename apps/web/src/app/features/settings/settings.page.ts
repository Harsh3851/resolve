import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  linkedSignal,
  signal,
} from '@angular/core';
import { ShortcutPreferencesService } from '../../core/shortcuts/shortcut-preferences.service';
import { type ThemePreference, ThemeService } from '../../core/theme/theme.service';
import { ShellStateService } from '../../shell/shell-state.service';
import { NAV_ITEMS } from '../../shell/navigation';
import { DesktopNotifications } from '../notifications/desktop-notifications';
import { NotificationPreferences } from '../notifications/notification-preferences';
import { NotificationSound, SOUND_COOLDOWN_MS } from '../notifications/notification-sound';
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

  protected readonly alerts = inject(NotificationPreferences);
  protected readonly sound = inject(NotificationSound);
  protected readonly desktop = inject(DesktopNotifications);
  protected readonly cooldownSeconds = SOUND_COOLDOWN_MS / 1000;
  /** On only while both the preference and the browser permission allow it. */
  protected readonly desktopOn = computed(
    () => this.alerts.prefs().desktop && this.desktop.permission() === 'granted',
  );
  protected readonly requesting = signal(false);

  constructor() {
    // The person may have changed the permission in the browser's site settings.
    this.desktop.refresh();
  }

  protected toggleSound(event: Event): void {
    const on = (event.target as HTMLInputElement).checked;
    this.alerts.set('sound', on);
    if (!on) return;
    // This click is the gesture browsers require before a page may start audio: create or
    // resume the context here, then play a sample once it is actually running.
    void this.sound.unlock().then((running) => {
      if (running) this.sound.play();
    });
  }

  protected togglePreview(event: Event): void {
    this.alerts.set('preview', (event.target as HTMLInputElement).checked);
  }

  protected async toggleDesktop(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    if (!input.checked) {
      this.alerts.set('desktop', false);
      return;
    }
    let permission = this.desktop.permission();
    if (permission !== 'granted') {
      // Asked only here, from the person's click, never on load.
      this.requesting.set(true);
      permission = await this.desktop.request();
      this.requesting.set(false);
    }
    const granted = permission === 'granted';
    this.alerts.set('desktop', granted);
    input.checked = granted;
  }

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
