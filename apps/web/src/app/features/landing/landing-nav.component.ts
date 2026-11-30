import { DOCUMENT } from '@angular/common';
import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { ThemeService } from '../../core/theme/theme.service';
import { BrandMarkComponent } from '../../ui/brand/brand-mark.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { IconComponent } from '../../ui/icon/icon.component';

/** Moves to an in-page section: scrolls (respecting reduced motion) and moves focus there. */
export function jumpTo(doc: Document, event: Event, id: string): void {
  const target = doc.getElementById(id);
  if (!target) return;
  event.preventDefault();
  const reduce = doc.defaultView?.matchMedia('(prefers-reduced-motion: reduce)').matches;
  target.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  target.focus({ preventScroll: true });
}

/** Landing page header: skip link, section links, theme switch, sign-in and sign-up. */
@Component({
  selector: 'rs-landing-nav',
  imports: [RouterLink, BrandMarkComponent, ButtonDirective, IconComponent],
  template: `
    <a class="skip" href="#top" (click)="jump($event, 'top')">Skip to content</a>

    <header class="nav">
      <div class="wrap nav-inner">
        <a routerLink="/" class="logo" aria-label="Resolve home">
          <rs-brand-mark [size]="26" />
          <span>Resolve</span>
        </a>
        <nav class="links" aria-label="Page sections">
          <a href="#features" (click)="jump($event, 'features')">Features</a>
          <a href="#how" (click)="jump($event, 'how')">How it works</a>
          <a href="#architecture" (click)="jump($event, 'architecture')">Architecture</a>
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
          <a routerLink="/auth/login" rsButton variant="ghost" size="sm">Sign in</a>
          <a
            routerLink="/auth/signup"
            rsButton
            variant="primary"
            size="sm"
            data-testid="landing-signup-nav"
            >Sign up</a
          >
        </div>
      </div>
    </header>
  `,
  styleUrl: './landing-nav.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LandingNavComponent {
  private readonly doc = inject(DOCUMENT);
  protected readonly theme = inject(ThemeService);

  protected jump(event: Event, id: string): void {
    jumpTo(this.doc, event, id);
  }
}
