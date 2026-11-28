import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  Directive,
  TemplateRef,
  computed,
  contentChildren,
  inject,
  input,
  model,
} from '@angular/core';
import { EmptyStateComponent } from '../empty-state/empty-state.component';
import { IconComponent } from '../icon/icon.component';
import { type IconName } from '../icon/icons';
import { SkeletonComponent } from '../skeleton/skeleton.component';

export interface DataTableColumn<T> {
  readonly key: string;
  readonly header: string;
  /** Plain-text cell value; use an `rsCell` template for rich cells. */
  readonly value?: (row: T) => string;
  /** Enables sorting on this column. */
  readonly sortValue?: (row: T) => string | number;
  readonly align?: 'start' | 'end';
  readonly width?: string;
  /** Hide below 768 px to keep the table readable on phones. */
  readonly hideOnMobile?: boolean;
}

export interface SortState {
  readonly key: string;
  readonly direction: 'asc' | 'desc';
}

export interface CellContext<T> {
  readonly $implicit: T;
}

/** Custom cell template: `<ng-template rsCell="status" let-row>...</ng-template>`. */
@Directive({ selector: 'ng-template[rsCell]' })
export class DataTableCellDirective<T> {
  readonly rsCell = input.required<string>();
  /** Typed row for `let-row` in strict templates. */
  readonly rsCellOf = input<readonly T[]>();
  readonly template = inject<TemplateRef<CellContext<T>>>(TemplateRef);

  static ngTemplateContextGuard<T>(
    _dir: DataTableCellDirective<T>,
    _ctx: unknown,
  ): _ctx is CellContext<T> {
    return true;
  }
}

/**
 * Data table pattern: semantic <table> with caption, sortable headers (aria-sort), sticky
 * header, comfortable/compact density, skeleton loading rows and an empty state.
 */
@Component({
  selector: 'rs-data-table',
  imports: [NgTemplateOutlet, IconComponent, SkeletonComponent, EmptyStateComponent],
  templateUrl: './data-table.component.html',
  styleUrl: './data-table.component.scss',
  host: { '[class.compact]': 'density() === "compact"' },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DataTableComponent<T> {
  readonly caption = input.required<string>();
  readonly captionVisible = input(false);
  readonly columns = input.required<readonly DataTableColumn<T>[]>();
  readonly rows = input.required<readonly T[]>();
  readonly rowKey = input.required<(row: T) => string>();
  readonly loading = input(false);
  readonly density = input<'comfortable' | 'compact'>('comfortable');
  readonly sort = model<SortState | null>(null);
  readonly emptyTitle = input('Nothing to show');
  readonly emptyDescription = input<string>();
  readonly emptyIcon = input<IconName>('inbox');

  private readonly cellTemplates =
    contentChildren<DataTableCellDirective<T>>(DataTableCellDirective);

  protected readonly templates = computed(() => {
    const map = new Map<string, TemplateRef<CellContext<T>>>();
    for (const c of this.cellTemplates()) {
      map.set(c.rsCell(), c.template);
    }
    return map;
  });

  protected readonly sortedRows = computed(() => {
    const rows = this.rows();
    const sort = this.sort();
    const col = sort ? this.columns().find((c) => c.key === sort.key) : undefined;
    if (!sort || !col?.sortValue) return rows;
    const get = col.sortValue;
    const dir = sort.direction === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => {
      const av = get(a);
      const bv = get(b);
      if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
      return String(av).localeCompare(String(bv), undefined, { numeric: true }) * dir;
    });
  });

  protected readonly skeletonRows = [0, 1, 2, 3, 4];

  protected ariaSort(col: DataTableColumn<T>): 'ascending' | 'descending' | 'none' | null {
    if (!col.sortValue) return null;
    const s = this.sort();
    if (s?.key !== col.key) return 'none';
    return s.direction === 'asc' ? 'ascending' : 'descending';
  }

  protected toggleSort(col: DataTableColumn<T>): void {
    const s = this.sort();
    if (s?.key !== col.key) this.sort.set({ key: col.key, direction: 'asc' });
    else if (s.direction === 'asc') this.sort.set({ key: col.key, direction: 'desc' });
    else this.sort.set(null);
  }

  protected sortIcon(col: DataTableColumn<T>): IconName {
    const s = this.sort();
    if (s?.key !== col.key) return 'arrow-up-down';
    return s.direction === 'asc' ? 'arrow-up' : 'arrow-down';
  }
}
