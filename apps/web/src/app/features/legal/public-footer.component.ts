import { ChangeDetectionStrategy, Component } from '@angular/core';
import { RouterLink } from '@angular/router';
import { BrandMarkComponent } from '../../ui/brand/brand-mark.component';
import { SUPPORT_EMAIL } from './legal-meta';

/** Footer of the public pages outside the landing page. */
@Component({
  selector: 'rs-public-footer',
  imports: [RouterLink, BrandMarkComponent],
  template: `
    <footer class="footer">
      <div class="wrap footer-inner">
        <span class="logo"><rs-brand-mark [size]="18" /> Resolve</span>
        <nav aria-label="Footer">
          <a routerLink="/">Home</a>
          <a routerLink="/privacy">Privacy notice</a>
          <a routerLink="/terms">Terms of service</a>
          <a [href]="'mailto:' + email">Contact</a>
        </nav>
        <span class="muted">© {{ year }} Resolve · a portfolio project</span>
      </div>
    </footer>
  `,
  styles: `
    :host {
      display: block;
    }
    .wrap {
      width: min(100% - 2rem, 72rem);
      margin-inline: auto;
    }
    .footer {
      padding-block: var(--rs-space-8);
      border-top: 1px solid var(--rs-border);
      font: var(--rs-text-body-sm);
    }
    .footer-inner {
      display: flex;
      flex-wrap: wrap;
      gap: var(--rs-space-4);
      align-items: center;
      justify-content: space-between;
      nav {
        display: flex;
        flex-wrap: wrap;
        gap: var(--rs-space-4);
      }
      a {
        color: var(--rs-text-muted);
      }
      a:focus-visible {
        outline: 2px solid var(--rs-focus-ring);
        outline-offset: 2px;
      }
    }
    .logo {
      display: inline-flex;
      gap: var(--rs-space-2);
      align-items: center;
      font: var(--rs-text-body-strong);
    }
    .muted {
      color: var(--rs-text-subtle);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PublicFooterComponent {
  protected readonly email = SUPPORT_EMAIL;
  protected readonly year = new Date().getFullYear();
}
