import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { BadgeComponent } from '../../ui/badge/badge.component';
import {
  PriorityBadgeComponent,
  StatusBadgeComponent,
} from '../../ui/badge/state-badges.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CardComponent } from '../../ui/card/card.component';
import {
  type DataTableColumn,
  DataTableCellDirective,
  DataTableComponent,
  type SortState,
} from '../../ui/data-table/data-table.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { TabComponent, TabsComponent } from '../../ui/tabs/tabs.component';
import { COMPONENT_INVENTORY, type InventoryEntry } from './component-inventory';
import { DsSectionComponent, DsSpecimenComponent } from './ds-section.component';

@Component({
  selector: 'rs-ds-layout',
  imports: [
    BadgeComponent,
    PriorityBadgeComponent,
    StatusBadgeComponent,
    ButtonDirective,
    CardComponent,
    DataTableComponent,
    DataTableCellDirective,
    IconComponent,
    PageHeaderComponent,
    TabComponent,
    TabsComponent,
    DsSectionComponent,
    DsSpecimenComponent,
  ],
  templateUrl: './ds-layout.component.html',
  styleUrl: './ds-layout.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DsLayoutComponent {
  protected readonly inventory = COMPONENT_INVENTORY;
  protected readonly sort = signal<SortState | null>({ key: 'name', direction: 'asc' });
  protected readonly tableLoading = signal(false);
  protected readonly tableEmpty = signal(false);
  protected readonly compact = signal(false);
  protected readonly tab = signal<string | null>('overview');

  protected readonly columns: readonly DataTableColumn<InventoryEntry>[] = [
    { key: 'name', header: 'Component', value: (r) => r.name, sortValue: (r) => r.name },
    { key: 'selector', header: 'Selector or service', hideOnMobile: true },
    { key: 'category', header: 'Category', value: (r) => r.category, sortValue: (r) => r.category },
    {
      key: 'states',
      header: 'States',
      align: 'end',
      value: (r) => String(r.states.length),
      sortValue: (r) => r.states.length,
    },
  ];
  protected readonly rowKey = (r: InventoryEntry): string => r.name;
}
