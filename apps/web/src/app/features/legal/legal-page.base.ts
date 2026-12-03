import { DOCUMENT } from '@angular/common';
import { Directive, afterNextRender, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { jumpTo } from '../landing/landing-nav.component';
import { LEGAL_EFFECTIVE_DATE, SUPPORT_EMAIL } from './legal-meta';

export interface LegalSection {
  readonly id: string;
  readonly title: string;
}

/** Shared behaviour of the legal pages: in-page contents links and the common facts. */
@Directive()
export abstract class LegalPageBase {
  private readonly doc = inject(DOCUMENT);
  protected readonly effectiveDate = LEGAL_EFFECTIVE_DATE;
  protected readonly email = SUPPORT_EMAIL;
  protected abstract readonly sections: readonly LegalSection[];

  constructor() {
    // Links such as /terms#acceptable-use open at that section.
    const fragment = inject(ActivatedRoute).snapshot.fragment;
    if (fragment) {
      afterNextRender(() => {
        const target = this.doc.getElementById(fragment);
        target?.scrollIntoView({ block: 'start' });
        target?.focus({ preventScroll: true });
      });
    }
  }

  /** Contents links scroll within the page (the router would treat `#id` as a new URL). */
  protected jump(event: Event, id: string): void {
    jumpTo(this.doc, event, id);
  }
}
