import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { type AgentAction, type AiTool } from '@resolve/shared';
import { formatDateTime } from '../../core/format/date';
import { BadgeComponent, type BadgeTone } from '../../ui/badge/badge.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { IconComponent } from '../../ui/icon/icon.component';
import { type IconName } from '../../ui/icon/icons';

export interface ActionDecision {
  readonly action: AgentAction;
  readonly approve: boolean;
  readonly reason?: string;
  readonly confirmUnverifiedSender?: boolean;
}

const TOOL: Record<AiTool, { label: string; icon: IconName; text: string }> = {
  getOrderStatus: {
    label: 'Look up an order',
    icon: 'search',
    text: 'Calls your order-status endpoint; the result is added to the ticket as a note.',
  },
  escalate: {
    label: 'Escalate',
    icon: 'trending-up',
    text: 'Raises the priority and records the reason as a note.',
  },
  tagTicket: { label: 'Add tags', icon: 'tag', text: 'Adds tags to this ticket.' },
};

const STATUS: Record<AgentAction['status'], { label: string; tone: BadgeTone }> = {
  proposed: { label: 'Waiting for approval', tone: 'warning' },
  approved: { label: 'Approved', tone: 'info' },
  executing: { label: 'Running', tone: 'info' },
  succeeded: { label: 'Done', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' },
  rejected: { label: 'Rejected', tone: 'neutral' },
};

/** Arguments as label/value pairs (values are untrusted model output: text only). */
function describeArgs(action: AgentAction): { label: string; value: string }[] {
  return Object.entries(action.args).map(([key, value]) => ({
    label: key === 'orderId' ? 'Order' : key.charAt(0).toUpperCase() + key.slice(1),
    value: Array.isArray(value) ? value.map(String).join(', ') : String(value),
  }));
}

/**
 * Tool actions the AI proposes. Nothing runs until a person approves it; an unverified
 * sender needs an extra confirmation; a rejection needs a reason; results show afterwards.
 */
@Component({
  selector: 'rs-ai-actions',
  imports: [BadgeComponent, ButtonDirective, IconComponent],
  template: `
    <ul class="list" role="list" aria-label="Proposed actions" data-testid="ai-actions">
      @for (a of actions(); track a.id) {
        @let tool = tools[a.tool];
        <li
          class="action"
          [attr.data-status]="a.status"
          data-testid="ai-action"
          [attr.data-tool]="a.tool"
        >
          <p class="title">
            <rs-icon [name]="tool.icon" [size]="16" />
            <span class="name">{{ tool.label }}</span>
            <rs-badge size="sm" [tone]="status[a.status].tone">{{
              status[a.status].label
            }}</rs-badge>
          </p>
          <dl class="args">
            @for (arg of args(a); track arg.label) {
              <div>
                <dt>{{ arg.label }}</dt>
                <dd>{{ arg.value }}</dd>
              </div>
            }
          </dl>
          @if (a.rationale) {
            <p class="why"><span class="muted">AI's reason:</span> {{ a.rationale }}</p>
          }
          @if (a.status === 'proposed') {
            <p class="muted">{{ tool.text }}</p>
            @if (injection()) {
              <p class="injection" role="note" data-testid="ai-action-injection">
                The customer's message looked like an attempt to steer the AI. Make sure this action
                is something you would do anyway.
              </p>
            }
            @if (canApprove()) {
              @if (injection()) {
                <label class="rs-check confirm">
                  <input
                    type="checkbox"
                    [checked]="injectionAcked().has(a.id)"
                    (change)="setInjectionAck(a.id, $any($event.target).checked)"
                    data-testid="ai-action-injection-ack"
                  />
                  I read the customer's message and this action is justified on its own.
                </label>
              }
              @if (needsConfirm(a)) {
                <label class="rs-check confirm" data-testid="ai-action-confirm">
                  <input
                    type="checkbox"
                    [checked]="confirmed().has(a.id)"
                    (change)="setConfirmed(a.id, $any($event.target).checked)"
                  />
                  The sender is unverified. I checked this request is genuine.
                </label>
              }
              @if (rejecting() === a.id) {
                <form class="row" (submit)="submitReject($event, a)">
                  <label class="rs-visually-hidden" [attr.for]="'reject-' + a.id">Reason</label>
                  <input
                    class="rs-input rs-input--sm"
                    [id]="'reject-' + a.id"
                    maxlength="500"
                    placeholder="Why not?"
                    [value]="reason()"
                    (input)="reason.set($any($event.target).value)"
                    data-testid="ai-action-reason"
                  />
                  <button
                    type="submit"
                    rsButton
                    size="sm"
                    variant="danger"
                    [disabled]="!reason().trim()"
                  >
                    Reject
                  </button>
                  <button
                    type="button"
                    rsButton
                    size="sm"
                    variant="ghost"
                    (click)="rejecting.set(null)"
                  >
                    Cancel
                  </button>
                </form>
              } @else {
                <div class="row">
                  <button
                    type="button"
                    rsButton
                    size="sm"
                    variant="primary"
                    [loading]="busyId() === a.id"
                    [disabled]="busyId() !== a.id && !ready(a)"
                    (click)="approve(a)"
                    data-testid="ai-action-approve"
                  >
                    Approve and run
                  </button>
                  <button
                    type="button"
                    rsButton
                    size="sm"
                    variant="ghost"
                    (click)="startReject(a)"
                    data-testid="ai-action-reject"
                  >
                    Reject…
                  </button>
                </div>
              }
            }
          } @else {
            @if (a.result) {
              <p class="result" data-testid="ai-action-result">{{ a.result }}</p>
            }
            @if (a.error) {
              <p class="error" data-testid="ai-action-error">{{ a.error }}</p>
            }
            @if (a.rejectReason) {
              <p class="muted">Rejected: {{ a.rejectReason }}</p>
            }
            @if (a.decidedAt) {
              <p class="muted">{{ formatDateTime(a.decidedAt) }}</p>
            }
          }
        </li>
      }
    </ul>
  `,
  styles: `
    .list {
      display: grid;
      gap: var(--rs-space-2);
      margin: 0;
      padding: 0;
      list-style: none;
    }
    .action {
      display: grid;
      gap: var(--rs-space-1-5);
      padding: var(--rs-space-2-5) var(--rs-space-3);
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius-md);
      background: var(--rs-surface-raised);
      &[data-status='proposed'] {
        border-color: var(--rs-warning-border);
      }
    }
    .title,
    .row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--rs-space-1-5);
      margin: 0;
    }
    .name {
      font: var(--rs-text-body-strong);
    }
    .args {
      display: grid;
      gap: var(--rs-space-0-5);
      margin: 0;
      font: var(--rs-text-body-sm);
      div {
        display: flex;
        gap: var(--rs-space-2);
      }
      dt {
        min-width: 4.5rem;
        color: var(--rs-text-muted);
      }
      dd {
        margin: 0;
        overflow-wrap: anywhere;
        font-family: var(--rs-font-mono);
      }
    }
    .why,
    .muted,
    .result,
    .error {
      margin: 0;
      font: var(--rs-text-body-sm);
    }
    .muted {
      color: var(--rs-text-muted);
    }
    .result {
      color: var(--rs-success-fg);
    }
    .injection {
      margin: 0;
      padding: var(--rs-space-1-5) var(--rs-space-2);
      border-radius: var(--rs-radius-sm);
      background: var(--rs-danger-bg);
      color: var(--rs-danger-fg);
      font: var(--rs-text-body-sm);
    }
    .error {
      color: var(--rs-danger-fg);
    }
    .confirm {
      align-items: flex-start;
      color: var(--rs-warning-fg);
    }
    .row .rs-input {
      flex: 1 1 10rem;
      width: auto;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AiActionsComponent {
  readonly actions = input.required<readonly AgentAction[]>();
  readonly canApprove = input(false);
  readonly busyId = input<string | null>(null);
  /** The ticket's triage or draft was flagged as a possible prompt injection (review M3). */
  readonly injection = input(false);
  readonly unverifiedSender = input(false);
  readonly decide = output<ActionDecision>();

  protected readonly tools = TOOL;
  protected readonly status = STATUS;
  protected readonly formatDateTime = formatDateTime;
  protected readonly confirmed = signal<ReadonlySet<string>>(new Set());
  /** Per action: the person read the customer's message (when injection is suspected). */
  protected readonly injectionAcked = signal<ReadonlySet<string>>(new Set());
  protected readonly rejecting = signal<string | null>(null);
  protected readonly reason = signal('');
  protected readonly pending = computed(() =>
    this.actions().filter((a) => a.status === 'proposed'),
  );

  protected args(a: AgentAction) {
    return describeArgs(a);
  }

  protected setConfirmed(id: string, checked: boolean): void {
    this.confirmed.update((s) => {
      const next = new Set(s);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  /** The server's flag, or an unverified sender known to the page. */
  protected needsConfirm(a: AgentAction): boolean {
    return a.requiresConfirmation || this.unverifiedSender();
  }

  protected ready(a: AgentAction): boolean {
    return (
      (!this.needsConfirm(a) || this.confirmed().has(a.id)) &&
      (!this.injection() || this.injectionAcked().has(a.id))
    );
  }

  protected setInjectionAck(id: string, checked: boolean): void {
    this.injectionAcked.update((s) => {
      const next = new Set(s);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  protected approve(a: AgentAction): void {
    if (!this.ready(a)) return;
    this.decide.emit({
      action: a,
      approve: true,
      confirmUnverifiedSender: this.needsConfirm(a),
    });
  }

  protected startReject(a: AgentAction): void {
    this.rejecting.set(a.id);
    this.reason.set('');
  }

  protected submitReject(event: Event, a: AgentAction): void {
    event.preventDefault();
    const reason = this.reason().trim();
    if (!reason) return;
    this.decide.emit({ action: a, approve: false, reason: reason.slice(0, 500) });
    this.rejecting.set(null);
  }
}
