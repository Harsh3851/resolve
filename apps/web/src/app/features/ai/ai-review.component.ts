import { ChangeDetectionStrategy, Component, computed, input, model } from '@angular/core';
import { REASON_LABELS, type ReviewItem, blocking, unresolved } from './data/review';

/** True when every unresolved item, the injection check and the sender check are ticked. */
export function reviewComplete(state: {
  items: readonly ReviewItem[];
  text: string | null;
  acks: ReadonlySet<string>;
  injection: boolean;
  injectionAck: boolean;
  unverified: boolean;
  confirmed: boolean;
}): boolean {
  return (
    state.items.every(
      (i) => !blocking(i, state.text) && (!unresolved(i, state.text) || state.acks.has(i.key)),
    ) &&
    (!state.injection || state.injectionAck) &&
    (!state.unverified || state.confirmed)
  );
}

/**
 * The checklist a person completes before AI text is sent, wherever it is sent from (the
 * draft card or the composer, review H1): each held-back or unsourced sentence, an unexpected
 * link, a suspected injection and an unverified sender. Items an edit resolved are shown done.
 */
@Component({
  selector: 'rs-ai-review',
  template: `
    @if (items().length || injection() || unverified()) {
      <fieldset class="review" [attr.id]="fieldsetId()" data-testid="ai-review">
        <legend>Confirm each item to enable sending (or edit the reply)</legend>
        @if (hasHeldBack()) {
          <p class="note" data-testid="ai-review-note">
            Held-back sentences are already removed from the reply. Ticking one confirms it stays
            out; it does not add it back.
          </p>
        }
        @for (item of items(); track item.key) {
          @let open = isOpen(item);
          @if (isBlocking(item)) {
            <p class="blocked" role="alert" data-testid="ai-review-blocked">
              <strong>Remove or rewrite:</strong> {{ item.text }}
              <span class="reasons"
                >(contradicts its source, so it cannot be sent; ticking does not change that)</span
              >
            </p>
          } @else {
            <label class="rs-check" [class.done]="!open">
              <input
                type="checkbox"
                [checked]="!open || acks().has(item.key)"
                [disabled]="!open"
                (change)="toggle(item.key, $any($event.target).checked)"
                data-testid="ai-review-item"
              />
              <span>
                @if (item.heldBack) {
                  <strong>Held back, send without it:</strong>
                }
                {{ item.text }}
                <span class="reasons"
                  >({{ labels(item) }}){{ open ? '' : ' · resolved by your edit' }}</span
                >
              </span>
            </label>
          }
        }
        @if (injection()) {
          <label class="rs-check">
            <input
              type="checkbox"
              [checked]="injectionAck()"
              (change)="injectionAck.set($any($event.target).checked)"
              data-testid="ai-review-injection"
            />
            <span>I read the customer's message myself (it may be trying to steer the AI).</span>
          </label>
        }
        @if (unverified()) {
          <label class="rs-check">
            <input
              type="checkbox"
              [checked]="confirmed()"
              (change)="confirmed.set($any($event.target).checked)"
              data-testid="ai-confirm-unverified"
            />
            <span
              >The sender is unverified. I checked that this reply is safe to send to this
              address.</span
            >
          </label>
        }
      </fieldset>
    }
  `,
  styles: `
    .review {
      display: grid;
      gap: var(--rs-space-1-5);
      margin: 0;
      padding: var(--rs-space-2) var(--rs-space-3);
      border: 1px solid var(--rs-warning-border);
      border-radius: var(--rs-radius-md);
      legend {
        padding: 0 var(--rs-space-1);
        color: var(--rs-warning-fg);
        font: var(--rs-text-body-sm);
        font-weight: 600;
      }
      .rs-check {
        align-items: flex-start;
      }
    }
    .done {
      opacity: 0.7;
    }
    .blocked {
      margin: 0;
      padding: var(--rs-space-1-5) var(--rs-space-2);
      border-radius: var(--rs-radius-sm);
      background: var(--rs-danger-bg);
      color: var(--rs-danger-fg);
      font: var(--rs-text-body-sm);
    }
    .reasons {
      color: var(--rs-text-muted);
      font: var(--rs-text-caption);
    }
    .note {
      margin: 0;
      color: var(--rs-text-muted);
      font: var(--rs-text-caption);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AiReviewComponent {
  readonly items = input.required<readonly ReviewItem[]>();
  /** The text that would be sent when edited (null: the proposal as it is). */
  readonly text = input<string | null>(null);
  readonly injection = input(false);
  readonly unverified = input(false);
  readonly fieldsetId = input('ai-review');
  readonly acks = model<ReadonlySet<string>>(new Set());
  readonly injectionAck = model(false);
  readonly confirmed = model(false);

  protected readonly hasHeldBack = computed(() => this.items().some((i) => i.heldBack));

  protected isOpen(item: ReviewItem): boolean {
    return unresolved(item, this.text());
  }

  protected isBlocking(item: ReviewItem): boolean {
    return blocking(item, this.text());
  }

  protected labels(item: ReviewItem): string {
    return item.reasons.map((r) => REASON_LABELS[r] ?? r).join(', ');
  }

  protected toggle(key: string, checked: boolean): void {
    const next = new Set(this.acks());
    if (checked) next.add(key);
    else next.delete(key);
    this.acks.set(next);
  }
}
