import { DOCUMENT } from '@angular/common';
import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { type ThemePreference, ThemeService } from '../../core/theme/theme.service';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { DsComponentsComponent } from './ds-components.component';
import { DsFoundationsComponent } from './ds-foundations.component';
import { DsLayoutComponent } from './ds-layout.component';

/**
 * Development-only gallery of every token and component state, for design and a11y review.
 * Excluded from production builds (see dev-routes.ts).
 */
@Component({
  selector: 'rs-design-system-page',
  imports: [PageHeaderComponent, DsFoundationsComponent, DsComponentsComponent, DsLayoutComponent],
  template: `
    <div class="rs-page">
      <rs-page-header
        eyebrow="Development only"
        heading="Design system"
        description="Resolve's tokens and components with every state, in the current theme. Switch themes to review both."
      >
        <div rsPageActions class="theme-switch" role="radiogroup" aria-label="Theme">
          @for (t of themes; track t.id) {
            <button
              type="button"
              role="radio"
              class="seg"
              [attr.aria-checked]="theme.preference() === t.id"
              (click)="theme.setPreference(t.id)"
            >
              {{ t.label }}
            </button>
          }
        </div>
      </rs-page-header>

      <nav class="toc" aria-label="On this page">
        @for (s of sections; track s.id) {
          <a class="toc-link" [href]="'#' + s.id" (click)="jump($event, s.id)">{{ s.label }}</a>
        }
      </nav>

      <rs-ds-foundations />
      <rs-ds-components />
      <rs-ds-layout />
    </div>
  `,
  styles: `
    .theme-switch {
      display: inline-flex;
      padding: 2px;
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius-md);
      background: var(--rs-surface-sunken);
    }
    .seg {
      height: 1.75rem;
      padding: 0 var(--rs-space-3);
      border: 0;
      border-radius: var(--rs-radius-sm);
      background: transparent;
      color: var(--rs-text-muted);
      font: var(--rs-text-body-strong);
      cursor: pointer;
    }
    .seg[aria-checked='true'] {
      background: var(--rs-surface-raised);
      color: var(--rs-text);
      box-shadow:
        var(--rs-shadow-1),
        0 0 0 1px var(--rs-border);
    }
    .toc {
      position: sticky;
      top: var(--rs-topbar-height);
      z-index: 5;
      display: flex;
      gap: var(--rs-space-1);
      margin-inline: calc(var(--rs-gutter) * -1);
      padding: var(--rs-space-2) var(--rs-gutter);
      overflow-x: auto;
      background: color-mix(in srgb, var(--rs-surface-base) 90%, transparent);
      backdrop-filter: blur(8px);
      scrollbar-width: none;
    }
    .toc-link {
      flex-shrink: 0;
      padding: var(--rs-space-1) var(--rs-space-2-5);
      border-radius: var(--rs-radius-full);
      color: var(--rs-text-muted);
      font: var(--rs-text-body-strong);
      text-decoration: none;
    }
    .toc-link:hover {
      background: var(--rs-surface-hover);
      color: var(--rs-text);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DesignSystemPageComponent {
  protected readonly theme = inject(ThemeService);
  private readonly doc = inject(DOCUMENT);
  protected readonly themes: readonly { id: ThemePreference; label: string }[] = [
    { id: 'light', label: 'Light' },
    { id: 'dark', label: 'Dark' },
    { id: 'system', label: 'System' },
  ];
  protected readonly sections = [
    { id: 'foundations', label: 'Tokens' },
    { id: 'actions', label: 'Actions' },
    { id: 'forms', label: 'Forms' },
    { id: 'status', label: 'Status' },
    { id: 'feedback', label: 'Feedback' },
    { id: 'layout', label: 'Layout and data' },
  ];

  /** In-page jump without touching the router URL (hash links would navigate to "/"). */
  protected jump(event: Event, id: string): void {
    event.preventDefault();
    const el = this.doc.getElementById(id);
    el?.scrollIntoView({ block: 'start' });
    el?.focus({ preventScroll: true });
  }
}
