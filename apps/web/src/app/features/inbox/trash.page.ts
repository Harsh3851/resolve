import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { TICKET_TRASH_DAYS, type TrashedTicket } from '@resolve/shared';
import { EMPTY, firstValueFrom, switchMap } from 'rxjs';
import { type AppError, toAppError } from '../../core/api/app-error';
import { formatDate, formatDateTime, formatRelative } from '../../core/format/date';
import { AuthService } from '../../core/identity/auth.service';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { ConfirmService } from '../../ui/dialog/confirm.service';
import { EmptyStateComponent } from '../../ui/empty-state/empty-state.component';
import { ErrorStateComponent } from '../../ui/error-state/error-state.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { SkeletonComponent } from '../../ui/skeleton/skeleton.component';
import { ToastService } from '../../ui/toast/toast.service';
import { MembersDirectory } from '../tickets/data/members-directory';
import { TicketTrashApi } from '../tickets/data/trash-api';
import { WorkspaceEvents } from '../../core/realtime/workspace-events';

/**
 * Deleted tickets (owners and admins, `tickets.delete`). A deleted ticket stays here for
 * TICKET_TRASH_DAYS and can be restored; "Delete permanently" erases it now (erasure requests)
 * after the person types the ticket number. Rows show metadata only, never the conversation.
 */
@Component({
  selector: 'rs-trash-page',
  imports: [
    RouterLink,
    BadgeComponent,
    ButtonDirective,
    EmptyStateComponent,
    ErrorStateComponent,
    IconComponent,
    PageHeaderComponent,
    SkeletonComponent,
  ],
  template: `
    <div class="page">
      <a class="back" routerLink="/inbox"><rs-icon name="arrow-left" [size]="14" /> Inbox</a>
      <rs-page-header
        heading="Deleted tickets"
        [description]="
          'Deleted tickets stay here for ' +
          days +
          ' days, then they and everything tied to them are erased. Restore one to put it back in the inbox, or delete it permanently now for an erasure request.'
        "
      />
      <section class="section" aria-labelledby="trash-title" data-testid="trash">
        <div class="section-head">
          <div>
            <h2 id="trash-title">In the trash</h2>
            <p>Only the subject and customer are shown. Restore a ticket to read it.</p>
          </div>
        </div>
        @let list = tickets();
        @if (loadError(); as error) {
          <rs-error-state
            [error]="error"
            heading="Could not load deleted tickets"
            (retry)="load()"
          />
        } @else if (list) {
          @if (list.length === 0) {
            <rs-empty-state
              size="sm"
              icon="trash"
              heading="Nothing in the trash"
              description="Tickets you delete or mark as spam appear here for 30 days."
              data-testid="trash-empty"
            />
          } @else {
            <ul class="rows" role="list" aria-label="Deleted tickets">
              @for (item of list; track item.ticket.id) {
                @let t = item.ticket;
                <li class="row" data-testid="trash-row" [attr.data-number]="t.number">
                  <div class="row-main">
                    <span class="row-title">
                      <span class="num">#{{ t.number }}</span> {{ t.subject }}
                      @if (item.deletion.reason === 'spam') {
                        <rs-badge size="sm" tone="warning" icon="octagon-alert">Spam</rs-badge>
                      }
                    </span>
                    <span class="row-sub">
                      {{ t.customer.name || t.customer.email }}
                      <span aria-hidden="true">·</span>
                      deleted
                      <time
                        [attr.datetime]="item.deletion.deletedAt"
                        [attr.title]="formatDateTime(item.deletion.deletedAt)"
                        >{{ formatRelative(item.deletion.deletedAt) }}</time
                      >
                      @if (deletedBy(item); as who) {
                        by {{ who }}
                      }
                    </span>
                    <span class="row-meta">
                      Erased on {{ formatDate(item.deletion.purgeAfter) }} unless restored
                    </span>
                  </div>
                  <div class="row-actions">
                    <button
                      type="button"
                      rsButton
                      size="sm"
                      variant="secondary"
                      [loading]="busy() === t.id + ':restore'"
                      [disabled]="busy() !== null"
                      [attr.aria-label]="'Restore ticket #' + t.number"
                      (click)="restore(item)"
                      data-testid="trash-restore"
                    >
                      <rs-icon name="refresh-cw" /> Restore
                    </button>
                    <button
                      type="button"
                      rsButton
                      size="sm"
                      variant="ghost"
                      class="danger"
                      [disabled]="busy() !== null"
                      [attr.aria-expanded]="confirming() === t.id"
                      [attr.aria-controls]="'purge-' + t.id"
                      [attr.aria-label]="'Delete permanently: ticket #' + t.number"
                      (click)="startPurge(item)"
                      data-testid="trash-purge"
                    >
                      <rs-icon name="trash" /> Delete permanently
                    </button>
                  </div>
                  @if (confirming() === t.id) {
                    <form
                      class="purge"
                      [id]="'purge-' + t.id"
                      (submit)="purge($event, item)"
                      data-testid="trash-purge-form"
                    >
                      <p class="purge-warning" role="alert">
                        This erases ticket #{{ t.number }}, its messages, notes, AI records and
                        attachments now. It cannot be undone.
                      </p>
                      <label class="purge-label" [for]="'purge-input-' + t.id">
                        Type <strong>{{ t.number }}</strong> to confirm
                      </label>
                      <div class="purge-row">
                        <input
                          class="rs-input rs-input--sm"
                          [id]="'purge-input-' + t.id"
                          inputmode="numeric"
                          autocomplete="off"
                          [value]="typed()"
                          (input)="typed.set($any($event.target).value)"
                          (keydown.escape)="cancelPurge()"
                          data-testid="trash-purge-input"
                        />
                        <button
                          type="submit"
                          rsButton
                          size="sm"
                          variant="danger"
                          [disabled]="typed().trim() !== '' + t.number"
                          [loading]="busy() === t.id + ':purge'"
                          data-testid="trash-purge-confirm"
                        >
                          Delete permanently
                        </button>
                        <button
                          type="button"
                          rsButton
                          size="sm"
                          variant="ghost"
                          (click)="cancelPurge()"
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  }
                </li>
              }
            </ul>
            @if (nextCursor()) {
              <div class="more">
                <button
                  type="button"
                  rsButton
                  variant="secondary"
                  [loading]="loadingMore()"
                  (click)="more()"
                >
                  Show more
                </button>
              </div>
            }
          }
        } @else {
          <div class="state" aria-busy="true">
            <rs-skeleton [lines]="4" />
            <span class="rs-visually-hidden" role="status">Loading deleted tickets</span>
          </div>
        }
      </section>
    </div>
  `,
  styleUrls: ['../settings/settings.shared.scss', './trash.page.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TrashPageComponent {
  private readonly auth = inject(AuthService);
  private readonly api = inject(TicketTrashApi);
  private readonly live = inject(WorkspaceEvents);
  private readonly directory = inject(MembersDirectory);
  private readonly toast = inject(ToastService);
  private readonly confirm = inject(ConfirmService);

  protected readonly days = TICKET_TRASH_DAYS;
  protected readonly formatDate = formatDate;
  protected readonly formatDateTime = formatDateTime;
  protected readonly formatRelative = formatRelative;

  protected readonly tickets = signal<readonly TrashedTicket[] | null>(null);
  protected readonly loadError = signal<AppError | null>(null);
  protected readonly nextCursor = signal<string | null>(null);
  protected readonly loadingMore = signal(false);
  /** `<ticketId>:restore` or `<ticketId>:purge` while a call runs. */
  protected readonly busy = signal<string | null>(null);
  protected readonly confirming = signal<string | null>(null);
  protected readonly typed = signal('');

  private readonly workspaceId = computed(() => this.auth.activeWorkspace()?.id ?? null);

  constructor() {
    effect(() => {
      const id = this.workspaceId();
      untracked(() => {
        if (!id) return;
        void this.directory.load(id);
        void this.load();
      });
    });
    // Another admin's delete or restore shows up here too.
    toObservable(this.workspaceId)
      .pipe(
        switchMap((id) => (id ? this.live.events(id) : EMPTY)),
        takeUntilDestroyed(),
      )
      .subscribe((event) => {
        if (event.kind === 'reset') void this.load(true);
        else if (event.type === 'ticket.deleted') void this.load(true);
        else if (event.type === 'ticket.restored') this.drop(event.data.ticket.id);
      });
  }

  protected deletedBy(item: TrashedTicket): string | null {
    const id = item.deletion.deletedBy;
    if (!id) return null;
    return id === this.auth.user()?.id ? 'you' : this.directory.name(id);
  }

  protected async load(quiet = false): Promise<void> {
    const ws = this.workspaceId();
    if (!ws) return;
    this.loadError.set(null);
    if (!quiet) this.tickets.set(null);
    try {
      const res = await firstValueFrom(this.api.list(ws));
      this.tickets.set(res.tickets);
      this.nextCursor.set(res.nextCursor);
    } catch (err: unknown) {
      if (quiet && this.tickets()) {
        this.toast.error('Could not refresh deleted tickets', {
          description: toAppError(err).message,
        });
      } else {
        this.loadError.set(toAppError(err));
      }
    }
  }

  protected async more(): Promise<void> {
    const ws = this.workspaceId();
    const cursor = this.nextCursor();
    if (!ws || !cursor) return;
    this.loadingMore.set(true);
    try {
      const res = await firstValueFrom(this.api.list(ws, cursor));
      const seen = new Set(this.tickets()?.map((t) => t.ticket.id));
      this.tickets.update((list) => [
        ...(list ?? []),
        ...res.tickets.filter((t) => !seen.has(t.ticket.id)),
      ]);
      this.nextCursor.set(res.nextCursor);
    } catch (err: unknown) {
      this.toast.error('Could not load more', { description: toAppError(err).message });
    } finally {
      this.loadingMore.set(false);
    }
  }

  private drop(ticketId: string): void {
    this.tickets.update((list) => list?.filter((t) => t.ticket.id !== ticketId) ?? null);
    if (this.confirming() === ticketId) this.cancelPurge();
  }

  protected async restore(item: TrashedTicket): Promise<void> {
    const ws = this.workspaceId();
    if (!ws || this.busy()) return;
    this.busy.set(`${item.ticket.id}:restore`);
    try {
      await firstValueFrom(this.api.restore(ws, item.ticket.id));
      this.drop(item.ticket.id);
      this.toast.success(`Ticket #${String(item.ticket.number)} restored`, {
        description: 'It is back in the inbox.',
      });
    } catch (err: unknown) {
      this.toast.error('Could not restore the ticket', { description: toAppError(err).message });
      await this.load(true);
    } finally {
      this.busy.set(null);
    }
  }

  protected startPurge(item: TrashedTicket): void {
    this.typed.set('');
    this.confirming.set(this.confirming() === item.ticket.id ? null : item.ticket.id);
    if (this.confirming()) {
      setTimeout(() => document.getElementById(`purge-input-${item.ticket.id}`)?.focus());
    }
  }

  protected cancelPurge(): void {
    this.confirming.set(null);
    this.typed.set('');
  }

  protected async purge(event: Event, item: TrashedTicket): Promise<void> {
    event.preventDefault();
    const ws = this.workspaceId();
    const t = item.ticket;
    if (!ws || this.busy() || this.typed().trim() !== String(t.number)) return;
    // Second, explicit confirmation for an irreversible erasure.
    const ok = await this.confirm.ask({
      title: `Erase ticket #${String(t.number)} now?`,
      message:
        'The ticket and everything tied to it are deleted for good. This cannot be undone and is recorded in the audit log.',
      confirmLabel: 'Erase permanently',
      tone: 'danger',
    });
    if (!ok) return;
    this.busy.set(`${t.id}:purge`);
    try {
      await firstValueFrom(this.api.purge(ws, t.id, t.number));
      this.drop(t.id);
      this.toast.success(`Ticket #${String(t.number)} erased permanently`);
    } catch (err: unknown) {
      this.toast.error('Could not erase the ticket', { description: toAppError(err).message });
      await this.load(true);
    } finally {
      this.busy.set(null);
    }
  }
}
