import { ChangeDetectionStrategy, Component } from '@angular/core';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { type DataTableColumn, DataTableComponent } from '../../ui/data-table/data-table.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { type IconName } from '../../ui/icon/icons';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';

interface KbDocument {
  readonly id: string;
  readonly title: string;
}

/**
 * Knowledge before the knowledge base is connected: the supported source formats (from
 * docs/ARCHITECTURE.md section 10) and the real, empty document table.
 */
@Component({
  selector: 'rs-knowledge-page',
  imports: [BadgeComponent, DataTableComponent, IconComponent, PageHeaderComponent],
  template: `
    <div class="rs-page rs-page--wide">
      <rs-page-header
        heading="Knowledge"
        description="The articles and documents AI drafts are grounded in. If it is not here, Resolve will not claim it."
      >
        <rs-badge rsPageActions [dot]="true">Not connected yet</rs-badge>
      </rs-page-header>

      <div class="layout">
        <aside class="sources" aria-labelledby="sources-title">
          <h2 id="sources-title">Sources you can add</h2>
          <ul role="list">
            @for (s of sources; track s.label) {
              <li>
                <span class="src-icon" aria-hidden="true"><rs-icon [name]="s.icon" /></span>
                <span class="src-text">
                  <span class="src-label">{{ s.label }}</span>
                  <span class="src-desc">{{ s.text }}</span>
                </span>
              </li>
            }
          </ul>
          <p class="note">
            <rs-icon name="link" [size]="14" />
            Drafts cite the exact passages they use; with no good match they ask for a human answer.
          </p>
        </aside>

        <rs-data-table
          caption="Documents"
          [captionVisible]="true"
          [columns]="columns"
          [rows]="documents"
          [rowKey]="rowKey"
          emptyIcon="book-open"
          emptyTitle="No documents yet"
          emptyDescription="Imported documents are split into passages and indexed inside your workspace only."
        />
      </div>
    </div>
  `,
  styleUrl: './knowledge.page.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class KnowledgePageComponent {
  protected readonly documents: readonly KbDocument[] = [];
  protected readonly rowKey = (d: KbDocument): string => d.id;
  protected readonly columns: readonly DataTableColumn<KbDocument>[] = [
    { key: 'title', header: 'Document', value: (d) => d.title },
    { key: 'source', header: 'Source', hideOnMobile: true },
    { key: 'passages', header: 'Passages', align: 'end', hideOnMobile: true },
    { key: 'status', header: 'Status' },
    { key: 'updated', header: 'Updated', hideOnMobile: true },
  ];
  protected readonly sources: readonly { icon: IconName; label: string; text: string }[] = [
    { icon: 'file-text', label: 'Markdown', text: 'Help-centre exports and docs-as-code' },
    { icon: 'layers', label: 'HTML', text: 'Sanitised to text, headings kept' },
    { icon: 'pencil', label: 'Plain text', text: 'Policies, macros, internal notes' },
    { icon: 'link', label: 'Public URL', text: 'Fetched once and re-imported on change' },
  ];
}
