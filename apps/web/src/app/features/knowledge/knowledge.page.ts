import { ChangeDetectionStrategy, Component } from '@angular/core';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { type Capability, FeaturePreviewComponent } from '../placeholder/feature-preview.component';

@Component({
  selector: 'rs-knowledge-page',
  imports: [PageHeaderComponent, FeaturePreviewComponent],
  template: `
    <div class="rs-page">
      <rs-page-header
        heading="Knowledge"
        description="The articles and documents AI drafts are grounded in. If it is not here, Resolve will not claim it."
      />
      <rs-feature-preview
        heading="Your knowledge base will live here"
        description="Import help-centre articles and internal docs. Resolve splits them into passages, indexes them inside your workspace, and cites them in every draft."
        [capabilities]="capabilities"
      >
        <div rsBlueprint class="bp bp-fade kb-bp">
          <div class="bp-row bp-row--spread">
            <span class="bp-bar bp-bar--strong" style="width: 8rem"></span>
            <span class="bp-pill"></span>
          </div>
          <div class="cols head">
            @for (col of columns; track col) {
              <span class="bp-label">{{ col }}</span>
            }
          </div>
          @for (row of rows; track $index) {
            <div class="bp-panel cols">
              <span class="bp-row">
                <span class="doc" aria-hidden="true"></span>
                <span class="bp-bar bp-bar--strong" [style.width.%]="row"></span>
              </span>
              <span class="bp-pill"></span>
              <span class="bp-bar" style="width: 2rem"></span>
              <span class="bp-pill"></span>
            </div>
          }
        </div>
      </rs-feature-preview>
    </div>
  `,
  styles: `
    .kb-bp {
      min-height: 22rem;
    }
    .cols {
      display: grid;
      grid-template-columns: minmax(0, 2.5fr) 4rem 3rem 4rem;
      align-items: center;
      gap: var(--rs-space-4);
    }
    .head {
      padding-inline: var(--rs-space-3);
    }
    .doc {
      width: 1.125rem;
      height: 1.375rem;
      flex-shrink: 0;
      border: 1px solid var(--rs-border-strong);
      border-radius: 3px;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class KnowledgePageComponent {
  protected readonly columns = ['Document', 'Source', 'Passages', 'Status'];
  protected readonly rows = [72, 58, 80, 46, 64];
  protected readonly capabilities: readonly Capability[] = [
    {
      icon: 'file-text',
      title: 'Bring your sources',
      text: 'Markdown, HTML, plain text or a public URL, up to 2 MB per document.',
    },
    {
      icon: 'link',
      title: 'Cited, not invented',
      text: 'Drafts must cite retrieved passages; with no good match, they ask for a human answer.',
    },
    {
      icon: 'refresh-cw',
      title: 'Stays current',
      text: 'Re-importing a changed document re-indexes it; unchanged content is skipped.',
    },
  ];
}
