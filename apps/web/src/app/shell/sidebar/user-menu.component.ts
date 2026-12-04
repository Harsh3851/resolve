import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { MatTooltip } from '@angular/material/tooltip';
import { RouterLink } from '@angular/router';
import { AvatarComponent } from '../../ui/avatar/avatar.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { MenuComponent, type MenuItem } from '../../ui/menu/menu.component';

export interface SessionUser {
  readonly name: string;
  readonly email: string;
}

export type UserMenuAction =
  'account' | 'preferences' | 'privacy' | 'terms' | 'sign-out' | 'sign-out-everywhere';

/** Signed-in user's menu; signed out, a sign-in link. Fed by the session from Phase 2. */
@Component({
  selector: 'rs-user-menu',
  imports: [RouterLink, MatTooltip, AvatarComponent, IconComponent, MenuComponent],
  template: `
    @if (user(); as u) {
      <rs-menu
        variant="ghost"
        triggerClass="user-trigger"
        triggerTestId="user-menu"
        [header]="u.email"
        [items]="items()"
        (selected)="action.emit($event)"
      >
        <rs-avatar [name]="u.name" [size]="24" aria-hidden="true" />
        @if (collapsed()) {
          <span class="rs-visually-hidden">Account: {{ u.name }}</span>
        } @else {
          <span class="name">{{ u.name }}</span>
        }
      </rs-menu>
    } @else {
      <a
        class="signin"
        routerLink="/auth/login"
        [matTooltip]="collapsed() ? 'Sign in' : ''"
        matTooltipPosition="right"
        [attr.aria-label]="collapsed() ? 'Sign in' : null"
      >
        <span class="glyph"><rs-icon name="log-in" /></span>
        @if (!collapsed()) {
          <span class="text">
            <span class="name">Sign in</span>
            <span class="sub">Not signed in</span>
          </span>
        }
      </a>
    }
  `,
  styles: `
    :host {
      display: block;
    }
    rs-menu {
      display: flex;
    }
    :host ::ng-deep .user-trigger,
    .signin {
      display: flex;
      align-items: center;
      justify-content: flex-start;
      gap: var(--rs-space-2-5);
      width: 100%;
      height: 2.5rem;
      padding: 0 var(--rs-space-2);
      border-radius: var(--rs-radius-md);
      color: var(--rs-text);
      text-decoration: none;
    }
    :host(.collapsed) ::ng-deep .user-trigger,
    :host(.collapsed) .signin {
      justify-content: center;
      padding: 0;
    }
    .signin:hover {
      background: var(--rs-surface-hover);
    }
    .glyph {
      display: grid;
      place-items: center;
      flex-shrink: 0;
      width: 1.5rem;
      height: 1.5rem;
      border-radius: 50%;
      background: var(--rs-surface-active);
      color: var(--rs-text-muted);
    }
    .text {
      display: flex;
      flex-direction: column;
      min-width: 0;
    }
    .name {
      font: var(--rs-text-body-strong);
    }
    .sub {
      color: var(--rs-text-subtle);
      font: var(--rs-text-caption);
    }
  `,
  host: { '[class.collapsed]': 'collapsed()' },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class UserMenuComponent {
  readonly user = input<SessionUser | null>(null);
  readonly collapsed = input(false);
  /** False for someone with no workspace: Preferences sits behind one, so it is not offered. */
  readonly hasWorkspace = input(true);
  readonly action = output<UserMenuAction>();

  protected readonly items = computed<MenuItem<UserMenuAction>[]>(() => {
    const all: MenuItem<UserMenuAction>[] = [
      { id: 'account', label: 'Account and security', icon: 'user' },
      { id: 'preferences', label: 'Preferences', icon: 'palette' },
      { id: 'privacy', label: 'Privacy notice', icon: 'eye-off', separatorBefore: true },
      { id: 'terms', label: 'Terms of service', icon: 'file-text' },
      { id: 'sign-out', label: 'Sign out', icon: 'log-out', separatorBefore: true },
      { id: 'sign-out-everywhere', label: 'Sign out everywhere', icon: 'shield-check' },
    ];
    return this.hasWorkspace() ? all : all.filter((i) => i.id !== 'preferences');
  });
}
