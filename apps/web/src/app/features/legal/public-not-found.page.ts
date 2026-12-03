import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AuthService } from '../../core/identity/auth.service';
import { ButtonDirective } from '../../ui/button/button.directive';
import { EmptyStateComponent } from '../../ui/empty-state/empty-state.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { PublicFooterComponent } from './public-footer.component';
import { PublicHeaderComponent } from './public-header.component';

/** 404 for signed-out visitors on a path that is not an app page (no sign-in redirect). */
@Component({
  selector: 'rs-public-not-found-page',
  imports: [
    RouterLink,
    ButtonDirective,
    EmptyStateComponent,
    IconComponent,
    PublicFooterComponent,
    PublicHeaderComponent,
  ],
  template: `
    <rs-public-header />
    <main id="main" tabindex="-1" data-testid="public-not-found">
      <rs-empty-state
        icon="compass"
        heading="Page not found"
        [headingLevel]="1"
        description="There is nothing at this address. It may have moved, or the link may be incomplete."
      >
        <a rsButton variant="primary" routerLink="/"><rs-icon name="arrow-left" /> Home</a>
        @if (auth.status() !== 'authenticated') {
          <a rsButton variant="secondary" routerLink="/auth/login">Sign in</a>
        }
      </rs-empty-state>
    </main>
    <rs-public-footer />
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      min-height: 100dvh;
      background: var(--rs-surface-base);
    }
    main {
      display: grid;
      flex: 1;
      place-items: center;
      padding: var(--rs-space-10) var(--rs-space-4);
      outline: none;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PublicNotFoundPageComponent {
  // The path is never echoed: it is attacker-chosen text shown on our domain.
  protected readonly auth = inject(AuthService);
}
