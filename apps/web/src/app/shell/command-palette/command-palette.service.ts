import { Dialog, DialogConfig, type DialogRef } from '@angular/cdk/dialog';
import { Overlay } from '@angular/cdk/overlay';
import { Injectable, computed, inject } from '@angular/core';
import { Router } from '@angular/router';
import { AuthService } from '../../core/identity/auth.service';
import { ShortcutPreferencesService } from '../../core/shortcuts/shortcut-preferences.service';
import { ThemeService } from '../../core/theme/theme.service';
import { navItemsFor } from '../navigation';
import { ShellStateService } from '../shell-state.service';
import { type Command } from './commands';

/** Commands that open a page of the active workspace: not offered when there is none. */
const WORKSPACE_COMMANDS: ReadonlySet<string> = new Set(['members']);

type CommandPaletteComponentType = import('./command-palette.component').CommandPaletteComponent;

/** Owns the ⌘K palette: the command list and opening/closing the dialog. */
@Injectable({ providedIn: 'root' })
export class CommandPaletteService {
  private readonly dialog = inject(Dialog);
  private readonly overlay = inject(Overlay);
  private readonly router = inject(Router);
  private readonly theme = inject(ThemeService);
  private readonly shell = inject(ShellStateService);
  private readonly shortcuts = inject(ShortcutPreferencesService);
  private readonly auth = inject(AuthService);
  private ref: DialogRef<unknown, CommandPaletteComponentType> | null = null;

  readonly commands = computed<readonly Command[]>(() => {
    const pref = this.theme.preference();
    const singleKey = this.shortcuts.singleKeyEnabled();
    // Without a workspace the two pages left are already below ("Create workspace", "Account and
    // security"), so there is nothing to add under Navigate.
    const hasWorkspace = this.auth.workspaces().length > 0;
    const nav: Command[] = (hasWorkspace ? navItemsFor(true) : []).map((item) => ({
      id: `go-${item.id}`,
      label: `Go to ${item.label}`,
      group: 'Navigate',
      icon: item.icon,
      keywords: [item.label, ...item.keywords],
      shortcut: singleKey ? item.shortcut : null,
      run: () => void this.router.navigateByUrl(item.path),
    }));
    const commands: Command[] = [
      ...nav,
      {
        id: 'theme-light',
        label: 'Use light theme',
        group: 'Preferences',
        icon: 'sun',
        keywords: ['appearance', 'mode', 'colour', 'color'],
        hint: pref === 'light' ? 'Current' : null,
        run: () => {
          this.theme.setPreference('light');
        },
      },
      {
        id: 'theme-dark',
        label: 'Use dark theme',
        group: 'Preferences',
        icon: 'moon',
        keywords: ['appearance', 'mode', 'colour', 'color', 'night'],
        hint: pref === 'dark' ? 'Current' : null,
        run: () => {
          this.theme.setPreference('dark');
        },
      },
      {
        id: 'theme-system',
        label: 'Match system theme',
        group: 'Preferences',
        icon: 'monitor',
        keywords: ['appearance', 'mode', 'auto', 'os'],
        hint: pref === 'system' ? 'Current' : null,
        run: () => {
          this.theme.setPreference('system');
        },
      },
      {
        id: 'toggle-sidebar',
        label: 'Toggle sidebar',
        group: 'Preferences',
        icon: 'panel-left-close',
        keywords: ['collapse', 'expand', 'navigation', 'menu'],
        shortcut: singleKey ? '[' : null,
        run: () => {
          this.shell.toggleSidebar();
        },
      },
      {
        id: 'new-workspace',
        label: 'Create workspace',
        group: 'Account',
        icon: 'plus',
        keywords: ['workspace', 'new', 'team'],
        run: () => void this.router.navigateByUrl('/workspaces/new'),
      },
      {
        id: 'members',
        label: 'Manage members',
        group: 'Account',
        icon: 'users',
        keywords: ['team', 'invite', 'roles'],
        run: () => void this.router.navigateByUrl('/settings/members'),
      },
      {
        id: 'account',
        label: 'Account and security',
        group: 'Account',
        icon: 'shield-check',
        keywords: ['password', 'sessions', 'devices', 'profile'],
        run: () => void this.router.navigateByUrl('/settings/account'),
      },
      {
        id: 'sign-out',
        label: 'Sign out',
        group: 'Account',
        icon: 'log-out',
        keywords: ['logout', 'log out'],
        run: () => void this.auth.logout(),
      },
    ];
    return hasWorkspace ? commands : commands.filter((c) => !WORKSPACE_COMMANDS.has(c.id));
  });

  isOpen(): boolean {
    return this.ref !== null;
  }

  async open(): Promise<void> {
    if (this.ref) return;
    const { CommandPaletteComponent } = await import('./command-palette.component');
    // A second trigger may have opened it while the chunk loaded.
    if (this.isOpen()) return;
    const config = Object.assign(
      new DialogConfig<unknown, DialogRef<unknown, CommandPaletteComponentType>>(),
      {
        ariaLabel: 'Command palette',
        ariaModal: true,
        width: '40rem',
        maxWidth: 'calc(100vw - 2rem)',
        panelClass: 'rs-palette-pane',
        backdropClass: 'rs-backdrop',
        autoFocus: 'first-tabbable',
        restoreFocus: true,
        positionStrategy: this.overlay.position().global().centerHorizontally().top('12vh'),
      },
    );
    const ref = this.dialog.open(CommandPaletteComponent, config);
    this.ref = ref;
    ref.closed.subscribe(() => {
      this.ref = null;
    });
  }

  close(): void {
    this.ref?.close();
  }

  toggle(): void {
    if (this.ref) this.close();
    else void this.open();
  }
}
