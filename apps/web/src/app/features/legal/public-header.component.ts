import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { RouterLink, RouterLinkActive } from '@angular/router';
import { AuthService } from '../../core/identity/auth.service';
import { ThemeService } from '../../core/theme/theme.service';
import { BrandMarkComponent } from '../../ui/brand/brand-mark.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { IconComponent } from '../../ui/icon/icon.component';

/**
 * Header of the public pages outside the landing page (legal pages, public 404): skip link,
 * the logo home, the legal pages, theme switch and sign-in.
 */
@Component({
  selector: 'rs-public-header',
  imports: [RouterLink, RouterLinkActive, BrandMarkComponent, ButtonDirective, IconComponent],
  template: `
    <a class="skip" href="#main" (click)="skip($event)">Skip to content</a>
    <header class="nav">
      <div class="wrap nav-inner">
        <a routerLink="/" class="logo" aria-label="Resolve home">
          <rs-brand-mark [size]="24" />
          <span>Resolve</span>
        </a>
        <nav class="links" aria-label="Legal">
          <a routerLink="/privacy" routerLinkActive="active" ariaCurrentWhenActive="page"
            >Privacy</a
          >
          <a routerLink="/terms" routerLinkActive="active" ariaCurrentWhenActive="page">Terms</a>
        </nav>
        <div class="nav-actions">
          <button
            type="button"
            class="icon-btn"
            [attr.aria-label]="theme.resolved() === 'dark' ? 'Use light theme' : 'Use dark theme'"
            (click)="theme.toggle()"
          >
            <rs-icon [name]="theme.resolved() === 'dark' ? 'sun' : 'moon'" [size]="16" />
          </button>
          @if (auth.status() === 'authenticated') {
            <a routerLink="/inbox" rsButton variant="secondary" size="sm" data-testid="public-back">
              Back to the app
            </a>
          } @else {
            <a routerLink="/auth/login" rsButton variant="secondary" size="sm">Sign in</a>
          }
        </div>
      </div>
    </header>
  `,
  styles: `
    :host {
      position: sticky;
      top: 0;
      z-index: 5;
      display: block;
    }
    .wrap {
      width: min(100% - 2rem, 72rem);
      margin-inline: auto;
    }
    .skip {
      position: absolute;
      top: -100px;
      left: var(--rs-space-4);
      z-index: 10;
      padding: var(--rs-space-2) var(--rs-space-3);
      border-radius: var(--rs-radius-md);
      background: var(--rs-surface-raised);
      &:focus {
        top: var(--rs-space-2);
      }
    }
    .nav {
      border-bottom: 1px solid var(--rs-border);
      background: color-mix(in srgb, var(--rs-surface-base) 88%, transparent);
      backdrop-filter: blur(8px);
    }
    .nav-inner {
      display: flex;
      gap: var(--rs-space-3);
      align-items: center;
      height: 3.5rem;
    }
    .logo {
      display: inline-flex;
      gap: var(--rs-space-2);
      align-items: center;
      color: inherit;
      font: var(--rs-text-title-sm);
      text-decoration: none;
    }
    .links {
      display: flex;
      gap: var(--rs-space-1);
      margin-left: var(--rs-space-2);
      a {
        padding: var(--rs-space-1) var(--rs-space-2);
        border-radius: var(--rs-radius-md);
        color: var(--rs-text-muted);
        font: var(--rs-text-body-sm);
        text-decoration: none;
        &:hover {
          background: var(--rs-surface-hover);
          color: var(--rs-text);
        }
        &.active {
          color: var(--rs-text);
          font-weight: 600;
        }
      }
    }
    .nav-actions {
      display: flex;
      gap: var(--rs-space-1);
      align-items: center;
      margin-left: auto;
    }
    .icon-btn {
      display: grid;
      place-items: center;
      width: 2rem;
      height: 2rem;
      border: 0;
      border-radius: var(--rs-radius-md);
      background: none;
      color: var(--rs-text-muted);
      cursor: pointer;
      &:hover {
        background: var(--rs-surface-hover);
      }
    }
    a:focus-visible,
    button:focus-visible {
      outline: 2px solid var(--rs-focus-ring);
      outline-offset: 2px;
    }
    @media (max-width: 400px) {
      .logo span {
        display: none;
      }
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PublicHeaderComponent {
  protected readonly theme = inject(ThemeService);
  /** Signed-in readers get a way back to the app instead of "Sign in". */
  protected readonly auth = inject(AuthService);

  constructor() {
    void this.auth.ensureRestored();
  }

  protected skip(event: Event): void {
    const main = document.getElementById('main');
    if (!main) return;
    event.preventDefault();
    main.focus();
    main.scrollIntoView({ block: 'start' });
  }
}
