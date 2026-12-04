import { LiveAnnouncer } from '@angular/cdk/a11y';
import {
  ChangeDetectionStrategy,
  Component,
  type ComponentRef,
  DestroyRef,
  ViewContainerRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { Title } from '@angular/platform-browser';
import { Router, RouterLink } from '@angular/router';
import {
  type Message,
  type MessageResult,
  type Ticket,
  type TicketPriority,
  type TicketStatus,
} from '@resolve/shared';
import { EMPTY, firstValueFrom, switchMap } from 'rxjs';
import { type AppError, toAppError } from '../../core/api/app-error';
import { AuthService } from '../../core/identity/auth.service';
import { NetworkStatusService } from '../../core/network/network-status.service';
import { BadgeComponent } from '../../ui/badge/badge.component';
import {
  StatusBadgeComponent,
  PriorityBadgeComponent,
} from '../../ui/badge/state-badges.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { ConfirmService } from '../../ui/dialog/confirm.service';
import { EmptyStateComponent } from '../../ui/empty-state/empty-state.component';
import { ErrorStateComponent } from '../../ui/error-state/error-state.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { SkeletonComponent } from '../../ui/skeleton/skeleton.component';
import { ToastService } from '../../ui/toast/toast.service';
import {
  DeliveryLog,
  PatchSet,
  type TicketChanges,
  isNewer,
  mergeMessages,
} from './data/live-list';
import { MembersDirectory } from './data/members-directory';
import { SlaClock } from './data/sla';
import { domainOf, senderLabel, senderRisk } from './data/sender-risk';
import { TicketApi } from './data/ticket-api';
import { TicketCounts } from './data/ticket-counts';
import { TicketTrashApi } from './data/trash-api';
import { type LiveEvent, WorkspaceEvents } from '../../core/realtime/workspace-events';
import { AiChatBadgeComponent } from './ai-chat-badge.component';
import { AiHandoverNotifier } from './data/ai-handover-notifier';
import { LiveIndicatorComponent } from './live-indicator.component';
import { type ComposerDraft, ReplyComposerComponent } from './reply-composer.component';
import { ThreadMessageComponent } from './thread-message.component';
import { TicketPanelComponent } from './ticket-panel.component';
import { type AiPanelComponent } from '../ai/ai-panel.component';
import { type AiDraft } from '@resolve/shared';

const OBJECT_ID = /^[a-f0-9]{24}$/;

/**
 * One ticket: the thread, the composer and the properties panel, kept live by the
 * workspace stream. Property changes are optimistic (shown at once, reverted with a toast
 * if the API refuses) and reconciled with server versions by `updatedAt`.
 */
@Component({
  selector: 'rs-ticket-detail-page',
  imports: [
    RouterLink,
    AiChatBadgeComponent,
    BadgeComponent,
    ButtonDirective,
    CalloutComponent,
    EmptyStateComponent,
    ErrorStateComponent,
    IconComponent,
    LiveIndicatorComponent,
    PriorityBadgeComponent,
    ReplyComposerComponent,
    SkeletonComponent,
    StatusBadgeComponent,
    ThreadMessageComponent,
    TicketPanelComponent,
  ],
  templateUrl: './ticket-detail.page.html',
  styleUrl: './ticket-detail.page.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TicketDetailPageComponent {
  /** Route parameter, bound by `withComponentInputBinding`. */
  readonly id = input.required<string>();

  protected readonly auth = inject(AuthService);
  private readonly api = inject(TicketApi);
  private readonly live = inject(WorkspaceEvents);
  protected readonly directory = inject(MembersDirectory);
  private readonly toast = inject(ToastService);
  private readonly confirm = inject(ConfirmService);
  private readonly announcer = inject(LiveAnnouncer);
  private readonly title = inject(Title);
  protected readonly online = inject(NetworkStatusService).online;
  protected readonly now = inject(SlaClock).now;

  private readonly panel = viewChild(TicketPanelComponent);
  private readonly composer = viewChild(ReplyComposerComponent);
  private readonly aiHost = viewChild('aiHost', { read: ViewContainerRef });
  private aiRef: ComponentRef<AiPanelComponent> | null = null;
  private aiLoading = false;
  private aiHostSeen: ViewContainerRef | undefined;
  /** The AI panel needs drafts.read (every role); its code loads lazily on demand. */
  protected readonly canSeeAi = computed(() => {
    this.auth.role();
    return this.auth.can('drafts.read');
  });

  protected readonly workspaceId = computed(() => this.auth.activeWorkspace()?.id ?? null);
  protected readonly meId = computed(() => this.auth.user()?.id ?? null);
  private readonly perms = computed(() => {
    this.auth.role();
    return {
      update: this.auth.can('tickets.update'),
      assign: this.auth.can('tickets.assign'),
      reply: this.auth.can('messages.reply'),
    };
  });
  protected readonly canUpdate = computed(() => this.perms().update);
  protected readonly canAssign = computed(() => this.perms().assign);
  /** Owners and admins can delete a ticket or mark it as spam (it moves to the trash). */
  protected readonly canDelete = computed(() => {
    this.auth.role();
    return this.auth.can('tickets.delete');
  });
  private readonly trashApi = inject(TicketTrashApi);
  protected readonly deleting = signal(false);
  /** Replies leave through the platform's address: the API requires a confirmed email (H2). */
  protected readonly replyNeedsVerification = computed(
    () => this.perms().reply && !this.auth.emailVerified(),
  );
  protected readonly canReply = computed(() => this.perms().reply && this.auth.emailVerified());

  private readonly base = signal<Ticket | null>(null);
  protected readonly messages = signal<readonly Message[]>([]);
  protected readonly hasMore = signal(false);
  protected readonly loadError = signal<AppError | null>(null);
  protected readonly notFound = signal(false);
  private readonly patches = signal(new PatchSet());
  protected readonly retrying = signal<string | null>(null);
  protected readonly merging = signal(false);
  protected readonly customerTickets = signal<readonly Ticket[] | null>(null);
  /** Merge cue (RL2): the earlier ticket this one may continue, for its number and subject. */
  protected readonly duplicateOf = signal<Ticket | null>(null);
  private readonly router = inject(Router);
  private readonly ticketCounts = inject(TicketCounts);
  private readonly handovers = inject(AiHandoverNotifier);

  protected readonly ticket = computed(() => {
    const t = this.base();
    return t ? this.patches().apply(t) : null;
  });

  protected readonly assigneeName = computed(() => {
    const t = this.ticket();
    if (!t?.assigneeId) return null;
    return t.assigneeId === this.meId() ? 'You' : this.directory.name(t.assigneeId);
  });

  /** Opened by mail that failed SPF/DKIM/DMARC (Phase 3 review). */
  protected readonly unverifiedSender = computed(() => {
    const t = this.ticket();
    return t?.unverifiedSender ?? false;
  });

  /** The workspace's own domains (members' addresses): look-alikes of these are flagged. */
  private readonly trustedDomains = computed(() => [
    ...this.directory.members().map((m) => domainOf(m.email)),
    domainOf(this.auth.user()?.email ?? ''),
  ]);

  protected readonly risk = computed(() => {
    const t = this.ticket();
    return t ? senderRisk(t.customer.email, this.trustedDomains()) : null;
  });

  protected readonly riskText = computed(() => {
    const r = this.risk();
    if (!r) return null;
    if (r.lookalikeOf) return `Look-alike of ${r.lookalikeOf}`;
    if (r.punycode) return 'Internationalised (punycode) domain';
    if (r.nonAscii) return 'Domain uses non-Latin letters';
    return null;
  });

  protected readonly customerLabel = computed(() => {
    const t = this.ticket();
    return t ? senderLabel(t.customer.name, t.customer.email) : '';
  });

  /** Closed and merged tickets are read-only; replying needs them reopened. */
  protected readonly readOnly = computed(() => {
    const t = this.ticket();
    return !t || t.status === 'closed' || t.mergedIntoId !== null;
  });

  private loadSeq = 0;
  private lastTyping = 0;
  private visitorTypingTimer: ReturnType<typeof setTimeout> | null = null;
  /** The widget visitor is typing (from `conversation.typing`), shown for a few seconds. */
  protected readonly visitorTyping = signal(false);
  protected readonly isWidget = computed(() => this.ticket()?.channel === 'widget');
  /** Seq of the last ticket event applied: orders same-millisecond versions. */
  private lastSeq = 0;
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private threadRefresh: ReturnType<typeof setTimeout> | null = null;
  /** Delivery states heard from live events: a response read earlier must not undo them. */
  private readonly deliveries = new DeliveryLog();

  protected readonly sendDraft = (draft: ComposerDraft): Promise<string | null> =>
    draft.mode === 'reply' ? this.reply(draft.text, draft.status) : this.note(draft.text);

  constructor() {
    effect(() => {
      const id = this.id();
      const workspaceId = this.workspaceId();
      untracked(() => {
        if (!workspaceId) return;
        void this.directory.load(workspaceId);
        void this.load(workspaceId, id, false);
      });
    });

    effect(() => {
      const t = this.ticket();
      if (t) this.title.setTitle(`#${t.number} ${t.subject} · Resolve`);
    });

    // AI panel: loaded with a dynamic import once the ticket is on screen (its own chunk, and
    // no @defer runtime in the initial bundle), then kept in sync through setInput.
    effect(() => {
      const host = this.aiHost();
      const t = this.ticket();
      const ws = this.workspaceId();
      const allowed = this.canSeeAi();
      untracked(() => {
        // A reload re-creates the host container (and destroys the panel inside it).
        if (host !== this.aiHostSeen) {
          this.aiHostSeen = host;
          this.aiRef = null;
        }
        if (!host || !t || !ws || !allowed) return;
        if (this.aiRef) {
          this.aiRef.setInput('ticket', t);
          this.aiRef.setInput('workspaceId', ws);
          return;
        }
        if (this.aiLoading) return;
        this.aiLoading = true;
        void import('../ai/ai-panel.component')
          .then(({ AiPanelComponent: Panel }) => {
            const current = this.ticket();
            const workspace = this.workspaceId();
            const target = this.aiHost();
            if (!current || !workspace || !target || this.aiRef) return;
            this.aiHostSeen = target;
            const ref = target.createComponent(Panel);
            ref.setInput('ticket', current);
            ref.setInput('workspaceId', workspace);
            ref.instance.insert.subscribe((event) => {
              this.insertIntoComposer(event);
            });
            ref.instance.sent.subscribe((result) => {
              this.onAiSent(result);
            });
            ref.instance.ticketChange.subscribe((ticket) => {
              this.applyServer(ticket);
            });
            this.aiRef = ref;
          })
          .catch(() => {
            // The AI chunk failed to load (offline): the ticket works without it.
          })
          .finally(() => {
            this.aiLoading = false;
          });
      });
    });

    inject(DestroyRef).onDestroy(() => {
      if (this.visitorTypingTimer) clearTimeout(this.visitorTypingTimer);
      if (this.threadRefresh) clearTimeout(this.threadRefresh);
    });

    toObservable(this.workspaceId)
      .pipe(
        switchMap((id) => (id ? this.live.events(id) : EMPTY)),
        takeUntilDestroyed(),
      )
      .subscribe((event) => {
        this.onLiveEvent(event);
      });
  }

  protected retryLoad(): void {
    const ws = this.workspaceId();
    if (ws) void this.load(ws, this.id(), false);
  }

  private async load(workspaceId: string, id: string, quiet: boolean): Promise<void> {
    const seq = ++this.loadSeq;
    this.loadError.set(null);
    this.notFound.set(false);
    if (!quiet) {
      this.base.set(null);
      this.messages.set([]);
      this.deliveries.clear();
      this.customerTickets.set(null);
      this.duplicateOf.set(null);
      this.patches.set(new PatchSet());
    }
    if (!OBJECT_ID.test(id)) {
      this.notFound.set(true);
      return;
    }
    const heard = this.deliveries.mark();
    try {
      const res = await firstValueFrom(this.api.get(workspaceId, id));
      if (seq !== this.loadSeq) return;
      const messages = res.messages.map((m) => this.deliveries.settle(m, heard));
      if (quiet) {
        // A refetch may have started before a reply or a change landed: newer wins, and
        // messages merge by id so nothing shown is dropped (review M2).
        this.applyServer(res.ticket);
        this.messages.update((list) => mergeMessages(list, messages));
      } else {
        this.base.set(res.ticket);
        this.messages.set(messages);
        void this.loadCustomerTickets(workspaceId, res.ticket);
        void this.loadDuplicateOf(workspaceId, res.ticket);
        this.focusHeading();
      }
      this.hasMore.set(res.hasMoreMessages);
    } catch (err: unknown) {
      if (seq !== this.loadSeq) return;
      const error = toAppError(err);
      if (error.status === 404) this.notFound.set(true);
      else if (quiet && this.base()) {
        this.toast.error('Could not refresh this ticket', { description: error.message });
      } else this.loadError.set(error);
    }
  }

  private async loadCustomerTickets(workspaceId: string, ticket: Ticket): Promise<void> {
    try {
      const res = await firstValueFrom(
        this.api.list(workspaceId, { customerEmail: ticket.customer.email, limit: '6' }),
      );
      if (this.base()?.id !== ticket.id) return;
      this.customerTickets.set(res.tickets.filter((t) => t.id !== ticket.id).slice(0, 5));
    } catch {
      // Optional context: leave the section hidden.
      this.customerTickets.set(null);
    }
  }

  /** Moves this ticket to the trash (or marks it as spam) and returns to the inbox. */
  protected async deleteTicket(reason: 'deleted' | 'spam'): Promise<void> {
    const ws = this.workspaceId();
    const t = this.base();
    if (!ws || !t || this.deleting()) return;
    const ok = await this.confirm.ask({
      title:
        reason === 'spam'
          ? `Mark ticket #${String(t.number)} as spam?`
          : `Delete ticket #${String(t.number)}?`,
      message:
        'It moves to Deleted tickets and can be restored for 30 days, then it is erased with its messages and AI records.',
      confirmLabel: reason === 'spam' ? 'Mark as spam' : 'Delete',
      tone: 'danger',
    });
    if (!ok) return;
    this.deleting.set(true);
    try {
      await firstValueFrom(this.trashApi.delete(ws, t.id, reason));
      this.ticketCounts.schedule();
      this.toast.success(
        reason === 'spam'
          ? `Ticket #${String(t.number)} marked as spam`
          : `Ticket #${String(t.number)} deleted`,
        {
          description: 'Find it under Deleted tickets for 30 days.',
          action: {
            label: 'Undo',
            run: () => {
              void firstValueFrom(this.trashApi.restore(ws, t.id)).then(
                () => this.toast.success(`Ticket #${String(t.number)} restored`),
                (err: unknown) =>
                  this.toast.error('Could not restore the ticket', {
                    description: toAppError(err).message,
                  }),
              );
            },
          },
        },
      );
      await this.router.navigateByUrl('/inbox');
    } catch (err: unknown) {
      this.toast.error('Could not delete the ticket', { description: toAppError(err).message });
    } finally {
      this.deleting.set(false);
    }
  }

  // ------------------------------------------------------------------ live updates

  private onLiveEvent(event: LiveEvent): void {
    // Badge counts piggyback on this page's stream (they never open one of their own).
    if (event.kind === 'reset' || event.type.startsWith('ticket.')) this.ticketCounts.schedule();
    const current = this.base();
    const ws = this.workspaceId();
    if (event.kind === 'reset') {
      if (ws) void this.load(ws, this.id(), true);
      return;
    }
    if (event.type === 'member.updated') {
      this.directory.rename(event.data.userId, event.data.displayName);
      return;
    }
    if (event.type === 'ticket.deleted' && current?.id === event.data.ticketId) {
      // Someone (maybe in another tab) deleted it: the conversation is gone from this view.
      if (!this.deleting()) {
        this.notFound.set(true);
        void this.announcer.announce(`Ticket #${String(event.data.number)} was deleted`, 'polite');
      }
      return;
    }
    // Heard also while the ticket is loading or the message is not on screen yet: the response
    // that brings the message may have been read before this state was recorded.
    if (event.type === 'message.updated' && event.data.ticketId === this.id()) {
      this.deliveries.record(event.data.messageId, event.data.delivery);
    }
    if (!current || !ws) return;
    switch (event.type) {
      case 'ticket.created':
      case 'ticket.updated':
        if (event.data.ticket.id === current.id) {
          const tieWins = event.seq > this.lastSeq;
          this.lastSeq = Math.max(this.lastSeq, event.seq);
          this.applyServer(event.data.ticket, tieWins);
        }
        break;
      case 'ai.chat.handover':
        this.handovers.notify(event.data, current.id);
        this.ticketCounts.schedule();
        break;
      case 'conversation.typing':
        if (event.data.ticketId === current.id && event.data.author === 'visitor') {
          this.visitorTyping.set(true);
          if (this.visitorTypingTimer) clearTimeout(this.visitorTypingTimer);
          this.visitorTypingTimer = setTimeout(() => {
            this.visitorTyping.set(false);
          }, 6000);
        }
        break;
      case 'message.created':
        // Events carry a compact summary, never the body (review H3): fetch the thread
        // unless this message is already shown (our own reply arrives in the response).
        if (event.data.ticketId === current.id) this.onMessageCreated(event.data.message.id);
        break;
      case 'message.updated':
        if (event.data.ticketId === current.id) {
          this.messages.update((list) =>
            list.map((m) =>
              m.id === event.data.messageId ? { ...m, delivery: event.data.delivery } : m,
            ),
          );
        }
        break;
      case 'ticket.merged':
        // Messages moved into the target; a source is now closed and points at it.
        if (event.data.targetId === current.id || event.data.sourceIds.includes(current.id)) {
          void this.load(ws, current.id, true);
        }
        break;
      case 'sla.breached':
        if (event.data.ticketId === current.id) {
          const at = new Date().toISOString();
          this.base.set({
            ...current,
            sla: {
              ...current.sla,
              breached: true,
              ...(event.data.kind === 'first_response'
                ? { firstResponseBreachedAt: current.sla.firstResponseBreachedAt ?? at }
                : { resolutionBreachedAt: current.sla.resolutionBreachedAt ?? at }),
            },
          });
          void this.announcer.announce(
            `SLA ${event.data.kind === 'first_response' ? 'first response' : 'resolution'} target breached`,
            'polite',
          );
        }
        break;
      default:
        break;
    }
  }

  /** Moves focus to the ticket heading after it opens, unless the person is already elsewhere. */
  private focusHeading(): void {
    afterNextRender(
      () => {
        const active = document.activeElement;
        const idle = !active || active === document.body || active.id === 'main-content';
        if (idle) this.host.nativeElement.querySelector<HTMLElement>('h1')?.focus();
      },
      { injector: this.injector },
    );
  }

  private applyServer(ticket: Ticket, tieWins = false): void {
    const current = this.base();
    if (current?.id === ticket.id && !isNewer(ticket, current, tieWins)) return;
    this.base.set(ticket);
    this.patches.update((s) => s.observe(ticket));
  }

  /**
   * Live events carry a summary only (review H3): fetch just that message (review M1). If the
   * fetch fails, fall back to one coalesced thread refetch, merged by id.
   */
  private onMessageCreated(messageId: string): void {
    const ws = this.workspaceId();
    const current = this.base();
    if (!ws || !current || this.messages().some((m) => m.id === messageId)) return;
    const ticketId = current.id;
    const heard = this.deliveries.mark();
    firstValueFrom(this.api.message(ws, ticketId, messageId))
      .then(({ message }) => {
        if (this.base()?.id === ticketId) this.addMessage(this.deliveries.settle(message, heard));
      })
      .catch(() => {
        this.scheduleThreadRefresh();
      });
  }

  private scheduleThreadRefresh(): void {
    if (this.threadRefresh) return;
    this.threadRefresh = setTimeout(() => {
      this.threadRefresh = null;
      const ws = this.workspaceId();
      const current = this.base();
      if (ws && current) void this.load(ws, current.id, true);
    }, 300);
  }

  private addMessage(message: Message): void {
    this.messages.update((list) => {
      if (list.some((m) => m.id === message.id)) {
        return list.map((m) => (m.id === message.id ? message : m));
      }
      return [...list, message].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    });
  }

  // ------------------------------------------------------------------ actions

  private async change(
    changes: TicketChanges,
    request: (ws: string, id: string) => Promise<Ticket>,
    failTitle: string,
  ): Promise<void> {
    const ws = this.workspaceId();
    const current = this.base();
    if (!ws || !current) return;
    const { set, id } = this.patches().add(current, changes);
    this.patches.set(set);
    try {
      const updated = await request(ws, current.id);
      this.patches.update((s) => s.drop(id));
      this.applyServer(updated);
    } catch (err: unknown) {
      this.patches.update((s) => s.drop(id));
      this.toast.error(failTitle, { description: toAppError(err).message });
    }
  }

  protected async setStatus(status: TicketStatus): Promise<void> {
    // Closed is read-only for everyone: make it a deliberate step.
    if (status === 'closed') {
      const ok = await this.confirm.ask({
        title: `Close #${this.base()?.number ?? ''}?`,
        message:
          'Closed tickets are read-only. A new message from the customer opens a new ticket.',
        confirmLabel: 'Close ticket',
        tone: 'danger',
      });
      if (!ok) return;
    }
    void this.change(
      { status },
      (ws, id) => firstValueFrom(this.api.update(ws, id, { status })),
      'Status not changed',
    );
  }

  protected setPriority(priority: TicketPriority): void {
    void this.change(
      { priority },
      (ws, id) => firstValueFrom(this.api.update(ws, id, { priority })),
      'Priority not changed',
    );
  }

  protected setAssignee(assigneeId: string | null): void {
    void this.change(
      { assigneeId },
      (ws, id) => firstValueFrom(this.api.assign(ws, id, assigneeId)),
      'Assignee not changed',
    );
  }

  protected setTags(tags: readonly string[]): void {
    void this.change(
      { tags: [...tags] },
      (ws, id) => firstValueFrom(this.api.update(ws, id, { tags: [...tags] })),
      'Tags not saved',
    );
  }

  private async reply(
    text: string,
    status: 'open' | 'pending' | 'resolved',
  ): Promise<string | null> {
    const ws = this.workspaceId();
    const current = this.base();
    if (!ws || !current) return 'This ticket is not loaded.';
    try {
      const res = await firstValueFrom(this.api.reply(ws, current.id, { text, status }));
      // Its delivery may have finished, and been heard, before this response arrived.
      this.addMessage(this.deliveries.settle(res.message));
      this.applyServer(res.ticket);
      void this.announcer.announce('Reply queued for sending', 'polite');
      return null;
    } catch (err: unknown) {
      return `Your reply was not sent. ${toAppError(err).message}`;
    }
  }

  private async note(text: string): Promise<string | null> {
    const ws = this.workspaceId();
    const current = this.base();
    if (!ws || !current) return 'This ticket is not loaded.';
    try {
      const res = await firstValueFrom(this.api.note(ws, current.id, text));
      this.addMessage(res.message);
      this.applyServer(res.ticket);
      void this.announcer.announce('Note added', 'polite');
      return null;
    } catch (err: unknown) {
      return `Your note was not saved. ${toAppError(err).message}`;
    }
  }

  /** AI text goes into the composer with its draft: same checklist, sent through the AI approval. */
  protected insertIntoComposer(event: { draft: AiDraft; text: string }): void {
    const composer = this.composer();
    const panel = this.aiRef?.instance;
    if (!composer || !panel) {
      this.toast.info('Replying is not available on this ticket');
      return;
    }
    composer.insertAi({
      draft: event.draft,
      text: event.text,
      unverified: this.ticket()?.unverifiedSender ?? false,
      approve: (approval) => panel.approveFromComposer(event.draft, approval),
    });
  }

  /** While an agent types on a widget ticket, tell the visitor (at most every 3 s). */
  protected onComposerTyping(): void {
    const ws = this.workspaceId();
    const t = this.base();
    const now = Date.now();
    if (!ws || t?.channel !== 'widget' || now - this.lastTyping < 3000) return;
    this.lastTyping = now;
    this.api.typing(ws, t.id).subscribe({ error: () => undefined });
  }

  /** An approved AI draft was sent through the reply path: show it like any reply. */
  protected onAiSent(result: MessageResult): void {
    this.addMessage(this.deliveries.settle(result.message));
    this.applyServer(result.ticket);
  }

  protected async retryDelivery(message: Message): Promise<void> {
    const ws = this.workspaceId();
    const current = this.base();
    if (!ws || !current) return;
    this.retrying.set(message.id);
    const heard = this.deliveries.mark();
    try {
      const res = await firstValueFrom(this.api.retryDelivery(ws, current.id, message.id));
      this.addMessage(this.deliveries.settle(res.message, heard));
      this.applyServer(res.ticket);
      this.toast.info('Sending again');
    } catch (err: unknown) {
      this.toast.error('Could not retry sending', { description: toAppError(err).message });
    } finally {
      this.retrying.set(null);
    }
  }

  protected reopen(): void {
    void this.setStatus('open');
  }

  protected async merge(numbers: readonly number[]): Promise<void> {
    const ws = this.workspaceId();
    const current = this.base();
    if (!ws || !current) return;
    this.merging.set(true);
    try {
      const sources: Ticket[] = [];
      for (const n of numbers) {
        const res = await firstValueFrom(this.api.list(ws, { q: `#${n}`, limit: '5' }));
        const found = res.tickets.find((t) => t.number === n);
        if (!found) {
          this.panel()?.mergeDone(`Ticket #${n} was not found.`);
          return;
        }
        if (found.mergedIntoId) {
          this.panel()?.mergeDone(`Ticket #${n} was already merged into another ticket.`);
          return;
        }
        sources.push(found);
      }
      const list = sources.map((t) => `#${t.number}`).join(', ');
      const ok = await this.confirm.ask({
        title: `Merge ${list} into #${current.number}?`,
        message: `Their messages move into #${current.number} and they are closed. This cannot be undone.`,
        confirmLabel: 'Merge tickets',
        tone: 'danger',
      });
      if (!ok) {
        this.panel()?.mergeDone(null);
        return;
      }
      const merged = await firstValueFrom(
        this.api.merge(
          ws,
          current.id,
          sources.map((t) => t.id),
        ),
      );
      this.applyServer(merged);
      this.panel()?.mergeDone(null);
      this.toast.success(`Merged ${list} into #${current.number}`);
      await this.load(ws, current.id, true);
    } catch (err: unknown) {
      this.panel()?.mergeDone(`Nothing was merged. ${toAppError(err).message}`);
    } finally {
      this.merging.set(false);
    }
  }

  private async loadDuplicateOf(workspaceId: string, ticket: Ticket): Promise<void> {
    const id = ticket.possibleDuplicateOfId;
    if (!id || ticket.mergedIntoId) return;
    try {
      const res = await firstValueFrom(this.api.get(workspaceId, id));
      if (this.base()?.id !== ticket.id) return;
      this.duplicateOf.set(res.ticket.mergedIntoId ? null : res.ticket);
    } catch {
      // The cue is a hint: without the earlier ticket there is nothing to offer.
    }
  }

  /** One-click merge of this ticket into the conversation it seems to continue. */
  protected async mergeIntoDuplicate(): Promise<void> {
    const ws = this.workspaceId();
    const current = this.base();
    const target = this.duplicateOf();
    if (!ws || !current || !target || this.merging()) return;
    const ok = await this.confirm.ask({
      title: `Merge #${current.number} into #${target.number}?`,
      message:
        `This ticket's messages move into #${target.number} and this ticket is closed. ` +
        (current.unverifiedSender
          ? 'The sender failed email checks: merge only if you are sure it is the same customer. '
          : '') +
        'This cannot be undone.',
      confirmLabel: 'Merge tickets',
      tone: 'danger',
    });
    if (!ok) return;
    this.merging.set(true);
    try {
      await firstValueFrom(this.api.merge(ws, target.id, [current.id]));
      this.toast.success(`Merged #${current.number} into #${target.number}`);
      void this.router.navigate(['/tickets', target.id]);
    } catch (err: unknown) {
      this.toast.error('Nothing was merged', { description: toAppError(err).message });
    } finally {
      this.merging.set(false);
    }
  }

  // ------------------------------------------------------------------ view helpers

  protected author(message: Message): string {
    const t = this.ticket();
    switch (message.authorType) {
      case 'customer':
        // The From header as received ("Name <address>"), else name and address together.
        return (
          message.email?.from ?? (t ? senderLabel(t.customer.name, t.customer.email) : 'Customer')
        );
      case 'agent':
        if (message.authorId && message.authorId === this.meId()) return 'You';
        return this.directory.find(message.authorId) ?? 'API integration';
      case 'ai':
        return 'Resolve AI';
      case 'system':
        return 'System';
    }
  }
}
