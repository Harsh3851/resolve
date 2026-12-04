import { LiveAnnouncer } from '@angular/cdk/a11y';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import {
  AI_SENTIMENTS,
  attachmentCountLabel,
  displayMessageText,
  type AiDraft,
  type AiSettings,
  type Message,
  type MessageResult,
  type OverrideTriageRequest,
  type Ticket,
  type TicketAiResponse,
} from '@resolve/shared';
import { filter, firstValueFrom, switchMap } from 'rxjs';
import { type AppError, toAppError } from '../../core/api/app-error';
import { formatDateTime } from '../../core/format/date';
import { AuthService } from '../../core/identity/auth.service';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { PRIORITY_STYLES, TICKET_PRIORITIES } from '../../ui/badge/ticket-states';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { CommitSelectComponent } from '../../ui/forms/commit-select.component';
import { type SelectOption } from '../../ui/forms/select.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { SkeletonComponent } from '../../ui/skeleton/skeleton.component';
import { ToastService } from '../../ui/toast/toast.service';
import { TicketApi } from '../tickets/data/ticket-api';
import { WorkspaceEvents } from '../../core/realtime/workspace-events';
import { type ActionDecision, AiActionsComponent } from './ai-actions.component';
import { AiChatCardComponent } from './ai-chat-card.component';
import { AiDraftComponent, type DraftApproval } from './ai-draft.component';
import { AiApi } from './data/ai-api';
import { band } from './data/review';

const SENTIMENT_LABELS: Record<(typeof AI_SENTIMENTS)[number], string> = {
  negative: 'Negative',
  neutral: 'Neutral',
  positive: 'Positive',
};

/** Shown by `Intl.DisplayNames` where available ("de" -> "German"). */
function languageName(code: string): string {
  if (code === 'und') return 'Undetermined';
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/**
 * What the customer wrote after `since`, one entry per message (at most 400 characters): a
 * message that is only files reads "📎 1 attachment", never an empty entry; the old automatic
 * "Attached <name>" caption counts as no text.
 */
export function customerMessagesSince(
  messages: readonly Pick<Message, 'direction' | 'createdAt' | 'text' | 'attachments'>[],
  since: number,
): string[] {
  return messages
    .filter((m) => m.direction === 'in' && Date.parse(m.createdAt) > since)
    .map((m) => {
      const text = displayMessageText(m.text, m.attachments).trim();
      if (!text) return attachmentCountLabel(m.attachments.length);
      return text.length > 400 ? `${text.slice(0, 400)}…` : text;
    })
    .filter((t) => t.length > 0);
}

/** The ticket's AI chat state moved on from the one the summary card shows. */
export function chatCardStale(ticketState: string | null, cardState: string | null): boolean {
  return ticketState !== null && cardState !== null && ticketState !== cardState;
}

/**
 * The AI assistant for one ticket: triage (with confidence, the reasons and overrides), the
 * cited draft and the proposed tool actions. It is optional by design: a failure here shows
 * a note and never blocks reading, replying or changing the ticket.
 */
@Component({
  selector: 'rs-ai-panel',
  imports: [
    RouterLink,
    AiActionsComponent,
    AiChatCardComponent,
    AiDraftComponent,
    BadgeComponent,
    ButtonDirective,
    CalloutComponent,
    CommitSelectComponent,
    IconComponent,
    SkeletonComponent,
  ],
  templateUrl: './ai-panel.component.html',
  styleUrl: './ai-panel.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AiPanelComponent {
  readonly ticket = input.required<Ticket>();
  readonly workspaceId = input.required<string>();
  /**
   * Puts AI text into the reply composer together with its draft, so the composer applies the
   * same checklist and sends through the AI approval (review H1).
   */
  readonly insert = output<{ readonly draft: AiDraft; readonly text: string }>();
  /** A draft was approved and sent: the reply and the updated ticket. */
  readonly sent = output<MessageResult>();
  /** The ticket changed here (taken over from the AI assistant). */
  readonly ticketChange = output<Ticket>();

  private readonly api = inject(AiApi);
  private readonly auth = inject(AuthService);
  private readonly toast = inject(ToastService);
  private readonly announcer = inject(LiveAnnouncer);
  private readonly live = inject(WorkspaceEvents);
  private readonly tickets = inject(TicketApi);

  protected readonly formatDateTime = formatDateTime;
  protected readonly band = band;
  protected readonly languageName = languageName;
  protected readonly priorityStyles = PRIORITY_STYLES;
  protected readonly sentimentLabels = SENTIMENT_LABELS;

  protected readonly data = signal<TicketAiResponse | null>(null);
  protected readonly loadError = signal<AppError | null>(null);
  protected readonly settings = signal<AiSettings | null>(null);
  protected readonly why = signal(false);
  protected readonly busy = signal<string | null>(null);
  protected readonly quotaError = signal<string | null>(null);
  /** Drafts the API refused as out of date (the ticket changed since drafting). */
  protected readonly staleDrafts = signal<ReadonlySet<string>>(new Set());
  /** Customer messages written after the latest draft (shown before any send-anyway). */
  protected readonly newMessages = signal<readonly string[]>([]);

  private readonly perms = computed(() => {
    this.auth.role();
    return {
      update: this.auth.can('tickets.update'),
      drafts: this.auth.can('drafts.approve'),
      actions: this.auth.can('agentActions.approve'),
      configure: this.auth.can('ai.configure'),
      reply: this.auth.can('messages.reply'),
    };
  });
  protected readonly canReply = computed(() => this.perms().reply);
  protected readonly canUpdate = computed(() => this.perms().update);
  protected readonly canDraft = computed(() => this.perms().drafts);
  protected readonly canAct = computed(() => this.perms().actions);
  protected readonly canConfigure = computed(() => this.perms().configure);

  protected readonly status = computed(() => this.data()?.aiStatus ?? this.ticket().aiStatus);
  protected readonly triage = computed(() => this.data()?.triage ?? null);
  /** Triage or a proposed draft flagged a possible prompt injection (shown on actions too). */
  protected readonly injectionSuspected = computed(
    () =>
      !!this.triage()?.injectionSuspected ||
      !!this.data()?.drafts.some(
        (d) => d.status === 'proposed' && d.flags.includes('injection_suspected'),
      ),
  );
  protected readonly latestDraft = computed<AiDraft | null>(() => this.data()?.drafts[0] ?? null);
  protected readonly olderDrafts = computed(() => this.data()?.drafts.slice(1, 6) ?? []);
  protected readonly actions = computed(() => {
    const list = this.data()?.actions ?? [];
    return [
      ...list.filter((a) => a.status === 'proposed'),
      ...list.filter((a) => a.status !== 'proposed'),
    ];
  });
  protected readonly quotaLeft = computed(() => {
    const u = this.settings()?.usage;
    return u ? Math.max(0, u.dailyQuota - u.used) : null;
  });
  /** Fields a low-confidence triage left for a person (newer API versions only). */
  protected readonly abstained = computed<readonly string[]>(
    () => (this.triage() as { abstained?: string[] } | null)?.abstained ?? [],
  );

  protected readonly categoryOptions = computed<readonly SelectOption[]>(() => {
    const cats = this.settings()?.categories ?? [];
    const current = this.triage()?.category;
    const all = current && !cats.includes(current) ? [...cats, current] : cats;
    return [
      { value: '', label: 'None' },
      ...all.map((c) => ({ value: c, label: c.replace(/_/g, ' ') })),
    ];
  });
  protected readonly priorityOptions: readonly SelectOption[] = TICKET_PRIORITIES.map((p) => ({
    value: p,
    label: PRIORITY_STYLES[p].label,
  }));
  protected readonly sentimentOptions: readonly SelectOption[] = AI_SENTIMENTS.map((s) => ({
    value: s,
    label: SENTIMENT_LABELS[s],
  }));

  private refetchTimer: ReturnType<typeof setTimeout> | null = null;
  private loadSeq = 0;
  /** Only another ticket clears and reloads the panel, not a new version of the same one. */
  private readonly ticketId = computed(() => this.ticket().id);

  constructor() {
    effect(() => {
      const ws = this.workspaceId();
      const id = this.ticketId();
      untracked(() => {
        this.data.set(null);
        this.why.set(false);
        void this.load(ws, id);
        void this.loadSettings(ws);
      });
    });

    // Any member edit (reply, status, priority, tags, assignment, merge) takes an AI-held chat
    // over on the server. Its live event reloads the card; if the stream missed it, the ticket
    // from the edit's response still does, in place (the card stays mounted), so it never keeps
    // "AI is answering". A new version in the same state reloads nothing.
    effect(() => {
      const state = this.ticket().aiChat?.state ?? null;
      untracked(() => {
        if (chatCardStale(state, this.data()?.chat?.state ?? null)) this.scheduleRefetch();
      });
    });

    toObservable(this.workspaceId)
      .pipe(
        switchMap((ws) => this.live.events(ws)),
        filter((e) => e.kind === 'reset' || this.concernsTicket(e)),
        takeUntilDestroyed(),
      )
      .subscribe((e) => {
        if (e.kind === 'event' && e.type === 'ai.draft.changed' && e.data.status === 'proposed') {
          void this.announcer.announce('AI draft ready', 'polite');
        }
        if (e.kind === 'event' && e.type === 'ai.action.changed' && e.data.status === 'proposed') {
          void this.announcer.announce('The AI proposes an action that needs approval', 'polite');
        }
        this.scheduleRefetch();
      });

    inject(DestroyRef).onDestroy(() => {
      if (this.refetchTimer) clearTimeout(this.refetchTimer);
    });
  }

  private concernsTicket(e: { kind: string; type?: string; data?: unknown }): boolean {
    const id = this.ticket().id;
    const data = e.data as { ticketId?: string; ticket?: { id: string }; changes?: string[] };
    if (e.type?.startsWith('ai.')) return data.ticketId === id;
    // The ticket's aiStatus moves (pending -> triaged / unavailable / quota_exceeded), or its
    // AI chat state does (answer, handover, resolution, take-over).
    return (
      e.type === 'ticket.updated' &&
      data.ticket?.id === id &&
      (data.changes ?? []).some((c) => c === 'aiStatus' || c === 'aiChat')
    );
  }

  private scheduleRefetch(): void {
    if (this.refetchTimer) return;
    this.refetchTimer = setTimeout(() => {
      this.refetchTimer = null;
      void this.load(this.workspaceId(), this.ticket().id);
    }, 250);
  }

  protected async load(ws: string, ticketId: string): Promise<void> {
    const seq = ++this.loadSeq;
    try {
      const res = await firstValueFrom(this.api.ticket(ws, ticketId));
      if (seq !== this.loadSeq) return;
      this.data.set(res);
      this.loadError.set(null);
    } catch (err: unknown) {
      if (seq === this.loadSeq) this.loadError.set(toAppError(err));
    }
  }

  private async loadSettings(ws: string): Promise<void> {
    try {
      this.settings.set(await firstValueFrom(this.api.settings(ws)));
    } catch {
      // Quota and categories are extras; the panel works without them.
    }
  }

  /** After "Take over": show the new ticket state at once and reload the card. */
  protected onTakenOver(ticket: Ticket | null): void {
    if (ticket) this.ticketChange.emit(ticket);
    this.scheduleRefetch();
  }

  protected retry(): void {
    void this.load(this.workspaceId(), this.ticket().id);
  }

  private quotaMessage(error: AppError): string {
    const wait = error.retryAfterSeconds
      ? ` Try again in about ${Math.ceil(error.retryAfterSeconds / 60)} min.`
      : '';
    return `Today's AI quota for this workspace is used up.${wait} Everything else keeps working.`;
  }

  private async run(key: string, task: () => Promise<void>, failTitle: string): Promise<void> {
    if (this.busy()) return;
    this.busy.set(key);
    this.quotaError.set(null);
    try {
      await task();
    } catch (err: unknown) {
      const error = toAppError(err);
      this.reloadIfDecided(error);
      if (error.status === 429) this.quotaError.set(this.quotaMessage(error));
      else this.toast.error(failTitle, { description: error.message });
    } finally {
      this.busy.set(null);
    }
  }

  /**
   * 409 `DRAFT_NOT_PENDING`: the draft on screen was replaced by a newer one, or sent or
   * discarded elsewhere (a teammate, another tab), and this page missed the live event. The
   * panel reloads so the current draft takes its place instead of a button that can only fail.
   */
  private reloadIfDecided(error: AppError): void {
    if (error.reason === 'DRAFT_NOT_PENDING') this.scheduleRefetch();
  }

  protected runTriage(): void {
    void this.run(
      'triage',
      async () => {
        await firstValueFrom(this.api.triage(this.workspaceId(), this.ticket().id));
        this.data.update((d) => (d ? { ...d, aiStatus: 'pending' } : d));
        void this.loadSettings(this.workspaceId());
      },
      'Triage was not started',
    );
  }

  protected generateDraft(): void {
    void this.run(
      'draft',
      async () => {
        await firstValueFrom(this.api.draft(this.workspaceId(), this.ticket().id));
        this.toast.info('Drafting a reply…', { description: 'It appears here when it is ready.' });
        void this.loadSettings(this.workspaceId());
      },
      'No draft was started',
    );
  }

  protected override(field: keyof OverrideTriageRequest, value: string): void {
    const body = {
      [field]: field === 'category' && value === '' ? null : value,
    } as OverrideTriageRequest;
    void this.run(
      `override-${field}`,
      async () => {
        const triage = await firstValueFrom(
          this.api.override(this.workspaceId(), this.ticket().id, body),
        );
        this.data.update((d) => (d ? { ...d, triage } : d));
        this.toast.success('Triage corrected', { description: 'Recorded as feedback for the AI.' });
      },
      'Correction not saved',
    );
  }

  protected approveDraft(draft: AiDraft, approval: DraftApproval): void {
    void this.run(
      'approve',
      async () => {
        try {
          await this.sendApproval(draft, approval);
        } catch (err: unknown) {
          const error = toAppError(err);
          if (error.reason === 'DRAFT_STALE') await this.markStale(draft);
          else if (error.reason === 'DRAFT_NEEDS_REVIEW') {
            this.toast.error('The reply still needs review', {
              description: this.needsReview(error),
            });
          } else if (error.reason === 'DRAFT_CONTRADICTS_SOURCE') {
            this.toast.error('The reply contradicts its source', {
              description: this.contradicts(error),
            });
          } else throw err;
        }
      },
      'The draft was not sent',
    );
  }

  /**
   * 422 `DRAFT_NEEDS_REVIEW`: the server re-checked what would be sent and found issues that
   * were not acknowledged (for example in edited text). Lists them and refetches the draft.
   */
  private needsReview(error: AppError): string {
    this.scheduleRefetch();
    const items = error.details.map((d) => d.message);
    if (items.length === 0) return error.message;
    const shown = items.slice(0, 3).join(' · ');
    return `Not sent: ${items.length === 1 ? 'one sentence needs' : `${items.length} sentences need`} review. ${shown}`;
  }

  /**
   * 422 `DRAFT_CONTRADICTS_SOURCE`: an edited reply still contains a sentence that contradicts
   * the article it cites. No acknowledgement can send it; it has to be removed or rewritten.
   */
  private contradicts(error: AppError): string {
    this.scheduleRefetch();
    const items = error.details.map((d) => d.message.replace(/^contradicted:\s*/, ''));
    const shown = items
      .slice(0, 2)
      .map((t) => `"${t}"`)
      .join(' · ');
    return `Not sent. Remove or rewrite ${items.length === 1 ? 'this sentence' : 'these sentences'}: ${shown || error.message}`;
  }

  /** Out of date: never send silently; show what the customer wrote since (review M2). */
  private async markStale(draft: AiDraft): Promise<void> {
    this.staleDrafts.update((s) => new Set(s).add(draft.id));
    try {
      const detail = await firstValueFrom(this.tickets.get(this.workspaceId(), this.ticket().id));
      this.newMessages.set(customerMessagesSince(detail.messages, Date.parse(draft.createdAt)));
    } catch {
      this.newMessages.set([]);
    }
    this.scheduleRefetch();
  }

  /**
   * Approval from the composer (inserted AI text): same request, same checks. Resolves with
   * a message to show, or null when sent.
   */
  async approveFromComposer(draft: AiDraft, approval: DraftApproval): Promise<string | null> {
    try {
      await this.sendApproval(draft, approval);
      return null;
    } catch (err: unknown) {
      const error = toAppError(err);
      if (error.reason === 'DRAFT_STALE') {
        await this.markStale(draft);
        return 'This AI draft is out of date: the conversation moved on. Regenerate it, or review the new messages first.';
      }
      if (error.reason === 'DRAFT_NEEDS_REVIEW') return this.needsReview(error);
      if (error.reason === 'DRAFT_CONTRADICTS_SOURCE') return this.contradicts(error);
      this.reloadIfDecided(error);
      return `Not sent. ${error.message}`;
    }
  }

  private async sendApproval(draft: AiDraft, approval: DraftApproval): Promise<void> {
    // Built first: older contract versions do not know the review fields (they are ignored).
    const body = {
      ...(approval.text ? { text: approval.text } : {}),
      confirmUnverifiedSender: approval.confirmUnverifiedSender,
      acknowledgedIssues: [...approval.acknowledgedIssues],
      acknowledgeStale: approval.acknowledgeStale,
    };
    const res = await firstValueFrom(
      this.api.approveDraft(this.workspaceId(), this.ticket().id, draft.id, body),
    );
    this.replaceDraft(res.draft);
    this.sent.emit(res.reply);
    void this.announcer.announce('Reply approved and queued for sending', 'polite');
  }

  protected rejectDraft(draft: AiDraft, reason: string): void {
    void this.run(
      'reject',
      async () => {
        this.replaceDraft(
          await firstValueFrom(
            this.api.rejectDraft(this.workspaceId(), this.ticket().id, draft.id, reason),
          ),
        );
        this.toast.info('Draft discarded', { description: 'Your reason helps improve drafts.' });
      },
      'The draft was not discarded',
    );
  }

  protected decide(decision: ActionDecision): void {
    const { action } = decision;
    void this.run(
      action.id,
      async () => {
        const updated = await firstValueFrom(
          decision.approve
            ? this.api.approveAction(
                this.workspaceId(),
                this.ticket().id,
                action.id,
                !!decision.confirmUnverifiedSender,
              )
            : this.api.rejectAction(
                this.workspaceId(),
                this.ticket().id,
                action.id,
                decision.reason ?? '',
              ),
        );
        this.data.update((d) =>
          d ? { ...d, actions: d.actions.map((a) => (a.id === updated.id ? updated : a)) } : d,
        );
      },
      decision.approve ? 'The action did not run' : 'The action was not rejected',
    );
  }

  private replaceDraft(draft: AiDraft): void {
    this.data.update((d) =>
      d ? { ...d, drafts: d.drafts.map((x) => (x.id === draft.id ? draft : x)) } : d,
    );
  }
}
