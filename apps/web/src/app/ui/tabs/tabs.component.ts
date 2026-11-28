import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  InjectionToken,
  type Signal,
  computed,
  contentChildren,
  forwardRef,
  inject,
  input,
  model,
  viewChildren,
} from '@angular/core';
import { BadgeComponent } from '../badge/badge.component';

let nextTabsId = 0;

interface TabsGroup {
  readonly groupId: string;
  readonly current: Signal<string | null>;
}

const TABS_GROUP = new InjectionToken<TabsGroup>('TABS_GROUP');

/** One panel of `rs-tabs`. Content stays in the DOM but hidden while inactive. */
@Component({
  selector: 'rs-tab',
  template: '<ng-content />',
  host: {
    role: 'tabpanel',
    tabindex: '0',
    class: 'rs-tab-panel',
    '[id]': 'panelId()',
    '[attr.aria-labelledby]': 'tabId()',
    '[hidden]': '!active()',
  },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TabComponent {
  readonly id = input.required<string>();
  readonly label = input.required<string>();
  readonly count = input<number | null>(null);
  readonly disabled = input(false);

  private readonly group = inject(TABS_GROUP);
  readonly active = computed(() => this.group.current() === this.id());
  readonly panelId = computed(() => `${this.group.groupId}-panel-${this.id()}`);
  readonly tabId = computed(() => `${this.group.groupId}-tab-${this.id()}`);
}

/**
 * WAI-ARIA tabs with automatic activation: Left/Right (and Home/End) move focus and select,
 * only the selected tab is in the tab order. `selected` is two-way bindable.
 */
@Component({
  selector: 'rs-tabs',
  imports: [BadgeComponent],
  providers: [{ provide: TABS_GROUP, useExisting: forwardRef(() => TabsComponent) }],
  template: `
    <div class="list" role="tablist" [attr.aria-label]="label()">
      @for (tab of tabs(); track tab.id(); let i = $index) {
        <button
          #tabButton
          type="button"
          role="tab"
          class="tab"
          [id]="groupId + '-tab-' + tab.id()"
          [attr.aria-selected]="tab.id() === current()"
          [attr.aria-controls]="groupId + '-panel-' + tab.id()"
          [attr.tabindex]="tab.id() === current() ? 0 : -1"
          [disabled]="tab.disabled()"
          (click)="select(tab.id())"
          (keydown)="onKeydown($event, i)"
        >
          {{ tab.label() }}
          @if (tab.count() !== null) {
            <rs-badge size="sm">{{ tab.count() }}</rs-badge>
          }
        </button>
      }
    </div>
    <ng-content />
  `,
  styles: `
    :host {
      display: block;
    }
    .list {
      display: flex;
      gap: var(--rs-space-1);
      overflow-x: auto;
      border-bottom: 1px solid var(--rs-border);
      scrollbar-width: none;
    }
    .tab {
      position: relative;
      display: inline-flex;
      align-items: center;
      gap: var(--rs-space-1-5);
      height: 2.25rem;
      padding: 0 var(--rs-space-2-5);
      border: 0;
      border-radius: var(--rs-radius-sm) var(--rs-radius-sm) 0 0;
      background: none;
      color: var(--rs-text-muted);
      font: var(--rs-text-body-strong);
      white-space: nowrap;
      cursor: pointer;
      transition: color var(--rs-duration-fast) var(--rs-ease-standard);
    }
    .tab:hover {
      color: var(--rs-text);
    }
    .tab:focus-visible {
      outline-offset: -2px;
    }
    .tab::after {
      content: '';
      position: absolute;
      right: var(--rs-space-2);
      bottom: -1px;
      left: var(--rs-space-2);
      height: 2px;
      border-radius: 2px 2px 0 0;
      background: var(--rs-accent);
      transform: scaleX(0);
      transition: transform var(--rs-duration-base) var(--rs-ease-out);
    }
    .tab[aria-selected='true'] {
      color: var(--rs-text);
    }
    .tab[aria-selected='true']::after {
      transform: scaleX(1);
    }
    .tab:disabled {
      color: var(--rs-text-disabled);
      cursor: not-allowed;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TabsComponent implements TabsGroup {
  readonly label = input.required<string>();
  readonly selected = model<string | null>(null);

  protected readonly tabs = contentChildren(TabComponent);
  private readonly buttons = viewChildren<ElementRef<HTMLButtonElement>>('tabButton');
  readonly groupId = `rs-tabs-${++nextTabsId}`;

  /** The selected id, falling back to the first enabled tab. */
  readonly current = computed(() => {
    const tabs = this.tabs();
    const sel = this.selected();
    if (sel !== null && tabs.some((t) => t.id() === sel)) return sel;
    return tabs.find((t) => !t.disabled())?.id() ?? null;
  });

  select(id: string): void {
    this.selected.set(id);
  }

  protected onKeydown(event: KeyboardEvent, index: number): void {
    const tabs = this.tabs();
    const enabled = tabs.map((t, i) => ({ t, i })).filter(({ t }) => !t.disabled());
    const pos = enabled.findIndex(({ i }) => i === index);
    let target: number | null = null;
    switch (event.key) {
      case 'ArrowRight':
        target = enabled[(pos + 1) % enabled.length]?.i ?? null;
        break;
      case 'ArrowLeft':
        target = enabled[(pos - 1 + enabled.length) % enabled.length]?.i ?? null;
        break;
      case 'Home':
        target = enabled[0]?.i ?? null;
        break;
      case 'End':
        target = enabled[enabled.length - 1]?.i ?? null;
        break;
      default:
        return;
    }
    event.preventDefault();
    if (target === null) return;
    const tab = tabs[target];
    if (!tab) return;
    this.select(tab.id());
    this.buttons()[target]?.nativeElement.focus();
  }
}
