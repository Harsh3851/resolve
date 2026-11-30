import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { type Member, type Ticket, type TicketPriority, type TicketStatus } from '@resolve/shared';
import { formatDateTime, formatRelative } from '../../core/format/date';
import { AvatarComponent } from '../../ui/avatar/avatar.component';
import {
  PriorityBadgeComponent,
  SlaBadgeComponent,
  StatusBadgeComponent,
} from '../../ui/badge/state-badges.component';
import {
  PRIORITY_STYLES,
  STATUS_STYLES,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
} from '../../ui/badge/ticket-states';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CommitSelectComponent } from '../../ui/forms/commit-select.component';
import { type SelectOption } from '../../ui/forms/select.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { CHANNEL_LABELS } from '../inbox/inbox-filters.component';
import { normaliseTag } from './data/ticket-filters';
import { slaTimers } from './data/sla';

/**
 * Ticket properties beside the thread: status, priority, assignee, tags, SLA timers, the
 * customer (with their other tickets) and merge. Editable controls appear only for roles
 * that may change them; everyone else sees the same facts as text.
 */
@Component({
  selector: 'rs-ticket-panel',
  imports: [
    RouterLink,
    AvatarComponent,
    ButtonDirective,
    CommitSelectComponent,
    IconComponent,
    PriorityBadgeComponent,
    SlaBadgeComponent,
    StatusBadgeComponent,
  ],
  templateUrl: './ticket-panel.component.html',
  styleUrl: './ticket-panel.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TicketPanelComponent {
  readonly ticket = input.required<Ticket>();
  readonly now = input(Date.now());
  readonly canUpdate = input(false);
  readonly canAssign = input(false);
  readonly members = input<readonly Member[]>([]);
  readonly meId = input<string | null>(null);
  readonly assigneeName = input<string | null>(null);
  readonly customerTickets = input<readonly Ticket[] | null>(null);
  readonly merging = input(false);

  readonly statusChange = output<TicketStatus>();
  readonly priorityChange = output<TicketPriority>();
  readonly assigneeChange = output<string | null>();
  readonly tagsChange = output<readonly string[]>();
  readonly merge = output<readonly number[]>();

  protected readonly statuses = TICKET_STATUSES;
  protected readonly priorities = TICKET_PRIORITIES;
  protected readonly statusStyles = STATUS_STYLES;
  protected readonly priorityStyles = PRIORITY_STYLES;
  protected readonly channelLabels = CHANNEL_LABELS;
  protected readonly formatDateTime = formatDateTime;
  protected readonly formatRelative = formatRelative;

  protected readonly statusOptions: readonly SelectOption[] = TICKET_STATUSES.map((s) => ({
    value: s,
    label: STATUS_STYLES[s].label,
  }));
  protected readonly priorityOptions: readonly SelectOption[] = TICKET_PRIORITIES.map((p) => ({
    value: p,
    label: PRIORITY_STYLES[p].label,
  }));
  protected readonly assigneeOptions = computed<readonly SelectOption[]>(() => {
    const options: SelectOption[] = [{ value: '', label: 'Unassigned' }];
    for (const m of this.members()) {
      options.push({
        value: m.userId,
        label: m.userId === this.meId() ? `${m.displayName} (you)` : m.displayName,
      });
    }
    const id = this.ticket().assigneeId;
    if (id && this.assigneeMissing()) options.push({ value: id, label: this.assigneeName() ?? '' });
    return options;
  });

  protected readonly tagDraft = signal('');
  protected readonly tagError = signal<string | null>(null);
  protected readonly mergeDraft = signal('');
  protected readonly mergeError = signal<string | null>(null);

  protected readonly timers = computed(() => slaTimers(this.ticket(), this.now()));
  protected readonly locked = computed(() => this.ticket().mergedIntoId !== null);
  /** The assignee left the workspace (or cannot work tickets): still show who it is. */
  protected readonly assigneeMissing = computed(() => {
    const id = this.ticket().assigneeId;
    return id !== null && !this.members().some((m) => m.userId === id);
  });

  protected addTag(event: Event): void {
    event.preventDefault();
    const tag = normaliseTag(this.tagDraft());
    const tags = this.ticket().tags;
    if (!tag) {
      this.tagError.set('Use 1-40 letters, digits, spaces, - _ :');
      return;
    }
    if (tags.length >= 20) {
      this.tagError.set('A ticket can have at most 20 tags.');
      return;
    }
    this.tagError.set(null);
    this.tagDraft.set('');
    if (!tags.includes(tag)) this.tagsChange.emit([...tags, tag]);
  }

  protected removeTag(tag: string): void {
    this.tagsChange.emit(this.ticket().tags.filter((t) => t !== tag));
  }

  protected submitMerge(event: Event): void {
    event.preventDefault();
    const raw = this.mergeDraft()
      .split(/[\s,]+/)
      .map((s) => s.replace(/^#/, ''))
      .filter(Boolean);
    const numbers = [...new Set(raw.map(Number))];
    if (!raw.length || numbers.some((n) => !Number.isInteger(n) || n <= 0)) {
      this.mergeError.set('Enter ticket numbers such as 12 or #12, separated by commas.');
      return;
    }
    if (numbers.includes(this.ticket().number)) {
      this.mergeError.set('A ticket cannot be merged into itself.');
      return;
    }
    if (numbers.length > 10) {
      this.mergeError.set('Merge at most 10 tickets at a time.');
      return;
    }
    this.mergeError.set(null);
    this.merge.emit(numbers);
  }

  /** Called by the page when the merge finished or failed. */
  mergeDone(error: string | null): void {
    this.mergeError.set(error);
    if (!error) this.mergeDraft.set('');
  }
}
