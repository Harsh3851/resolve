import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { CommandPaletteService } from '../../shell/command-palette/command-palette.service';
import { ButtonDirective } from '../../ui/button/button.directive';
import { EmptyStateComponent } from '../../ui/empty-state/empty-state.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { KbdComponent } from '../../ui/kbd/kbd.component';

@Component({
  selector: 'rs-not-found-page',
  imports: [RouterLink, ButtonDirective, EmptyStateComponent, IconComponent, KbdComponent],
  template: `
    <div class="rs-page wrap">
      <div class="stack">
        <p class="code" aria-hidden="true"></p>
        <rs-empty-state
          icon="compass"
          heading="Page not found"
          [headingLevel]="1"
          [description]="
            'There is nothing at ' + path + '. It may have moved, or the link may be incomplete.'
          "
        >
          <a rsButton variant="primary" routerLink="/inbox">
            <rs-icon name="inbox" />
            Go to inbox
          </a>
          <button type="button" rsButton variant="secondary" (click)="palette.open()">
            Search
            <rs-kbd keys="Mod+K" [subtle]="true" />
          </button>
        </rs-empty-state>
      </div>
    </div>
  `,
  styles: `
    .wrap {
      display: grid;
      place-items: center;
      min-height: calc(100dvh - var(--rs-topbar-height) - 4rem);
    }
    .stack {
      display: flex;
      flex-direction: column;
      align-items: center;
    }
    /* Decorative numeral drawn as generated content (not text for assistive tech or axe). */
    .code::before {
      content: '404';
    }
    .code {
      margin-bottom: calc(var(--rs-space-5) * -1);
      color: var(--rs-border);
      font: 700 6rem/1 var(--rs-font-sans);
      letter-spacing: -0.06em;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NotFoundPageComponent {
  protected readonly palette = inject(CommandPaletteService);
  protected readonly path = inject(Router).url;
}
