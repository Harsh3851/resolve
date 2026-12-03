import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import {
  TICKET_AI_FILTERS,
  TICKET_CHANNELS,
  type Member,
  type TicketAiFilter,
  type TicketChannel,
  type TicketPriority,
  type TicketStatus,
} from '@resolve/shared';
import { ButtonDirective, IconButtonDirective } from '../../ui/button/button.directive';
import { CommitSelectComponent } from '../../ui/forms/commit-select.component';
import { type SelectOption } from '../../ui/forms/select.component';
import { IconComponent } from '../../ui/icon/icon.component';
import {
  PRIORITY_STYLES,
  STATUS_STYLES,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
} from '../../ui/badge/ticket-states';
import {
  AI_FILTER_LABELS,
  type TicketFilter,
  type TicketSort,
  type TicketView,
  activeFilterCount,
  normaliseTag,
} from '../tickets/data/ticket-filters';

export const CHANNEL_LABELS: Record<TicketChannel, string> = {
  email: 'Email',
  widget: 'Chat widget',
  api: 'API',
};

const SORT_LABELS: Record<TicketSort, string> = {
  lastMessageAt: 'Latest activity',
  createdAt: 'Created',
  slaDueAt: 'SLA due (running timers only)',
  number: 'Ticket number',
};

interface Chip {
  readonly key: string;
  readonly label: string;
  readonly clear: Partial<TicketFilter>;
}

/**
 * Search, saved views and the filter panel of the inbox. Stateless apart from the search
 * draft: every change is emitted as a whole filter, and the page puts it in the URL.
 */
@Component({
  selector: 'rs-inbox-filters',
  imports: [ButtonDirective, CommitSelectComponent, IconButtonDirective, IconComponent],
  templateUrl: './inbox-filters.component.html',
  styleUrl: './inbox-filters.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class InboxFiltersComponent {
  readonly filter = input.required<TicketFilter>();
  readonly views = input.required<readonly TicketView[]>();
  readonly activeViewId = input<string | null>(null);
  readonly members = input<readonly Member[]>([]);
  readonly meId = input<string | null>(null);
  /** Admins can save a view for the whole workspace. */
  readonly canShare = input(false);

  readonly filterChange = output<TicketFilter>();
  readonly saveView = output<{ name: string; shared: boolean }>();
  readonly deleteView = output<TicketView>();

  protected readonly statuses = TICKET_STATUSES;
  protected readonly priorities = TICKET_PRIORITIES;
  protected readonly channels = TICKET_CHANNELS;
  protected readonly aiValues = TICKET_AI_FILTERS;
  protected readonly aiLabels = AI_FILTER_LABELS;
  protected readonly statusStyles = STATUS_STYLES;
  protected readonly priorityStyles = PRIORITY_STYLES;
  protected readonly channelLabels = CHANNEL_LABELS;
  protected readonly sortLabels = SORT_LABELS;
  protected readonly sorts = Object.keys(SORT_LABELS) as TicketSort[];

  protected readonly channelOptions: readonly SelectOption[] = [
    { value: '', label: 'Any channel' },
    ...TICKET_CHANNELS.map((c) => ({ value: c, label: CHANNEL_LABELS[c] })),
  ];
  protected readonly slaOptions: readonly SelectOption[] = [
    { value: '', label: 'Any SLA state' },
    { value: 'breached', label: 'Breached' },
    { value: 'ok', label: 'Not breached' },
  ];
  protected readonly sortOptions: readonly SelectOption[] = this.sorts.map((s) => ({
    value: s,
    label: SORT_LABELS[s],
  }));
  protected readonly assigneeOptions = computed<readonly SelectOption[]>(() => [
    { value: '', label: 'Anyone' },
    { value: 'me', label: 'Me' },
    { value: 'none', label: 'Unassigned' },
    ...this.otherMembers().map((m) => ({ value: m.userId, label: m.displayName })),
  ]);

  protected readonly search = signal('');
  protected readonly tagDraft = signal('');
  protected readonly tagError = signal(false);
  protected readonly naming = signal(false);
  protected readonly viewName = signal('');
  protected readonly viewShared = signal(false);
  private readonly nameInput = viewChild<ElementRef<HTMLInputElement>>('nameInput');
  private debounce: ReturnType<typeof setTimeout> | null = null;

  protected readonly count = computed(() => activeFilterCount(this.filter()));
  protected readonly otherMembers = computed(() =>
    this.members().filter((m) => m.userId !== this.meId()),
  );

  protected readonly chips = computed<readonly Chip[]>(() => {
    const f = this.filter();
    const chips: Chip[] = [];
    if (f.priorities.length) {
      chips.push({
        key: 'priority',
        label: `Priority: ${f.priorities.map((p) => PRIORITY_STYLES[p].label).join(', ')}`,
        clear: { priorities: [] },
      });
    }
    if (f.assignee) {
      const name =
        f.assignee === 'me'
          ? 'Me'
          : f.assignee === 'none'
            ? 'Unassigned'
            : (this.members().find((m) => m.userId === f.assignee)?.displayName ?? 'A member');
      chips.push({ key: 'assignee', label: `Assignee: ${name}`, clear: { assignee: null } });
    }
    if (f.tag) chips.push({ key: 'tag', label: `Tag: ${f.tag}`, clear: { tag: null } });
    if (f.channel) {
      chips.push({
        key: 'channel',
        label: `Channel: ${CHANNEL_LABELS[f.channel]}`,
        clear: { channel: null },
      });
    }
    if (f.ai.length) {
      chips.push({
        key: 'ai',
        label: `AI chat: ${f.ai.map((a) => AI_FILTER_LABELS[a]).join(', ')}`,
        clear: { ai: [] },
      });
    }
    if (f.sla) {
      chips.push({
        key: 'sla',
        label: f.sla === 'breached' ? 'SLA breached' : 'SLA not breached',
        clear: { sla: null },
      });
    }
    return chips;
  });

  constructor() {
    // Follow the URL (back/forward, views) unless the person is mid-typing.
    effect(() => {
      const q = this.filter().q;
      if (this.debounce === null) this.search.set(q);
    });
    inject(DestroyRef).onDestroy(() => {
      if (this.debounce) clearTimeout(this.debounce);
    });
  }

  private emit(changes: Partial<TicketFilter>): void {
    this.filterChange.emit({ ...this.filter(), ...changes });
  }

  protected onSearch(value: string): void {
    this.search.set(value);
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = null;
      this.emit({ q: value.trim().slice(0, 200) });
    }, 300);
  }

  protected submitSearch(event: Event): void {
    event.preventDefault();
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = null;
    this.emit({ q: this.search().trim().slice(0, 200) });
  }

  protected toggleStatus(status: TicketStatus, checked: boolean): void {
    const current = this.filter().statuses;
    this.emit({
      statuses: checked ? [...current, status] : current.filter((s) => s !== status),
    });
  }

  protected togglePriority(priority: TicketPriority, checked: boolean): void {
    const current = this.filter().priorities;
    this.emit({
      priorities: checked ? [...current, priority] : current.filter((p) => p !== priority),
    });
  }

  protected toggleAi(value: TicketAiFilter, checked: boolean): void {
    const current = this.filter().ai;
    this.emit({ ai: checked ? [...current, value] : current.filter((a) => a !== value) });
  }

  protected setAssignee(value: string): void {
    this.emit({ assignee: value || null });
  }

  protected setChannel(value: string): void {
    this.emit({
      channel: (TICKET_CHANNELS as readonly string[]).includes(value)
        ? (value as TicketChannel)
        : null,
    });
  }

  protected setSla(value: string): void {
    this.emit({ sla: value === 'breached' || value === 'ok' ? value : null });
  }

  protected setSort(value: string): void {
    const sort = (this.sorts as string[]).includes(value) ? (value as TicketSort) : 'lastMessageAt';
    // SLA due reads soonest first; the others newest first.
    this.emit({ sort, order: sort === 'slaDueAt' ? 'asc' : 'desc' });
  }

  protected toggleOrder(): void {
    this.emit({ order: this.filter().order === 'asc' ? 'desc' : 'asc' });
  }

  protected applyTag(event: Event): void {
    event.preventDefault();
    const raw = this.tagDraft();
    if (!raw.trim()) {
      this.tagError.set(false);
      this.emit({ tag: null });
      return;
    }
    const tag = normaliseTag(raw);
    this.tagError.set(tag === null);
    if (tag) {
      this.tagDraft.set('');
      this.emit({ tag });
    }
  }

  protected clearChip(chip: Chip): void {
    this.emit(chip.clear);
  }

  protected clearAll(): void {
    this.emit({ priorities: [], assignee: null, tag: null, channel: null, sla: null, ai: [] });
  }

  protected selectView(view: TicketView): void {
    this.filterChange.emit(view.filter);
  }

  protected startNaming(): void {
    this.naming.set(true);
    this.viewName.set('');
    this.viewShared.set(false);
    setTimeout(() => this.nameInput()?.nativeElement.focus());
  }

  protected commitView(event: Event): void {
    event.preventDefault();
    const name = this.viewName().trim().slice(0, 40);
    if (!name) return;
    this.saveView.emit({ name, shared: this.canShare() && this.viewShared() });
    this.naming.set(false);
  }

  protected cancelNaming(): void {
    this.naming.set(false);
  }
}
