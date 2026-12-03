import { ChangeDetectionStrategy, Component } from '@angular/core';
import { RouterLink } from '@angular/router';
import { LegalPageBase, type LegalSection } from './legal-page.base';
import { PublicFooterComponent } from './public-footer.component';
import { PublicHeaderComponent } from './public-header.component';

/** Public terms of service with the acceptable-use rules (/terms, /terms#acceptable-use). */
@Component({
  selector: 'rs-terms-page',
  imports: [RouterLink, PublicFooterComponent, PublicHeaderComponent],
  templateUrl: './terms.page.html',
  styleUrl: './legal.page.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TermsPageComponent extends LegalPageBase {
  protected readonly sections: readonly LegalSection[] = [
    { id: 'agreement', title: 'These terms' },
    { id: 'service', title: 'A portfolio service' },
    { id: 'accounts', title: 'Accounts and workspaces' },
    { id: 'content', title: 'Your content' },
    { id: 'ai', title: 'AI features' },
    { id: 'acceptable-use', title: 'Acceptable use' },
    { id: 'liability', title: 'Disclaimer and liability' },
    { id: 'ending', title: 'Ending, changes and law' },
    { id: 'contact', title: 'Contact' },
  ];
}
