import { ChangeDetectionStrategy, Component } from '@angular/core';
import { RouterLink } from '@angular/router';
import { LegalPageBase, type LegalSection } from './legal-page.base';
import { PublicFooterComponent } from './public-footer.component';
import { PublicHeaderComponent } from './public-header.component';

/**
 * Public privacy notice (/privacy). Facts follow the system: docs/DEPLOY.md section 8 (retention)
 * and docs/legal/subprocessors.md (providers); change them there and here together.
 */
@Component({
  selector: 'rs-privacy-page',
  imports: [RouterLink, PublicFooterComponent, PublicHeaderComponent],
  templateUrl: './privacy.page.html',
  styleUrl: './legal.page.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PrivacyPageComponent extends LegalPageBase {
  protected readonly sections: readonly LegalSection[] = [
    { id: 'who', title: 'Who we are' },
    { id: 'data', title: 'What we store and why' },
    { id: 'browser', title: 'Cookies and browser storage' },
    { id: 'ai', title: 'AI processing' },
    { id: 'subprocessors', title: 'Service providers' },
    { id: 'retention', title: 'How long we keep data' },
    { id: 'rights', title: 'Your rights and choices' },
    { id: 'security', title: 'Security' },
    { id: 'demo', title: 'Demo, children and changes' },
    { id: 'contact', title: 'Contact and grievances' },
  ];
}
