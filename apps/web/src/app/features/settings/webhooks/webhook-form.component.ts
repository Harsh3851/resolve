import {
  ChangeDetectionStrategy,
  Component,
  type OnInit,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule } from '@angular/forms';
import { WEBHOOK_EVENT_TYPES, type WebhookEventType } from '@resolve/shared';
import { type AppError } from '../../../core/api/app-error';
import { ButtonDirective } from '../../../ui/button/button.directive';
import { CalloutComponent } from '../../../ui/callout/callout.component';
import { TextFieldComponent } from '../../../ui/forms/text-field.component';
import { applyServerErrors } from '../../../ui/forms/server-errors';
import { maxLength, minLength, pattern, required } from '../../../ui/forms/validators';

/**
 * Plain-language meaning of each event (docs/webhooks.md). The picker lists the shared
 * `WEBHOOK_EVENT_TYPES`, so a new event appears without a change here; keyed by string so that
 * labels for events another branch adds (ticket.deleted, ticket.restored) compile before and
 * after it merges, and an event without a label still shows its id.
 */
export const EVENT_LABELS: Readonly<Record<string, string>> = {
  'ticket.created': 'A ticket was opened',
  'ticket.updated': 'Status, priority, assignee, tags, subject or category changed',
  'ticket.resolved': 'A ticket was resolved',
  'ticket.replied': 'An agent or an approved AI draft replied',
  'ticket.deleted': 'An owner or admin deleted the ticket or marked it as spam',
  'ticket.restored': 'A deleted ticket was restored from the trash',
  'message.received': 'The customer wrote',
  'sla.breached': 'A first-response or resolution target passed',
  'draft.approved': 'An AI draft was approved and sent',
  'csat.received': 'The customer rated the ticket',
};

export interface WebhookFormValue {
  readonly url: string;
  readonly description: string;
  readonly events: readonly WebhookEventType[];
}

/** An https URL without credentials (plain http is accepted only by non-production servers). */
const URL_PATTERN = /^https?:\/\/[^\s/@]+(?:[/?#]\S*)?$/i;

/**
 * URL, description and events of a webhook endpoint (create and edit). The parent calls the
 * API; a server refusal comes back through `error` and is shown on the fields it names.
 */
@Component({
  selector: 'rs-webhook-form',
  imports: [ReactiveFormsModule, ButtonDirective, CalloutComponent, TextFieldComponent],
  template: `
    <form [formGroup]="form" (ngSubmit)="submit()" novalidate [attr.data-testid]="testId()">
      <div class="form-grid">
        <rs-text-field
          formControlName="url"
          label="Endpoint URL"
          type="url"
          placeholder="https://example.com/hooks/resolve"
          hint="HTTPS on a public address. Requests are signed with the endpoint's secret."
          autocomplete="off"
          [errorMessages]="{ pattern: 'Enter a full URL starting with https://.' }"
        />
        <rs-text-field
          formControlName="description"
          label="Description"
          [optional]="true"
          placeholder="CRM sync"
          autocomplete="off"
        />
      </div>
      <fieldset class="events" [attr.aria-describedby]="eventsError() ? eventsErrorId : null">
        <legend>
          Events
          <button type="button" rsButton size="sm" variant="link" (click)="toggleAll()">
            {{ selected().size === allEvents.length ? 'Clear all' : 'Select all' }}
          </button>
        </legend>
        @for (event of allEvents; track event) {
          <label class="event">
            <input
              type="checkbox"
              [checked]="selected().has(event)"
              (change)="toggle(event, $any($event.target).checked)"
            />
            <span>
              <code class="event-id">{{ event }}</code>
              @if (labels[event]; as label) {
                <span class="event-label">{{ label }}</span>
              }
            </span>
          </label>
        }
        @if (eventsError()) {
          <p class="events-error" [id]="eventsErrorId">Choose at least one event.</p>
        }
      </fieldset>
      @if (formError(); as message) {
        <rs-callout class="spaced" tone="danger" [live]="true">{{ message }}</rs-callout>
      }
      <div class="form-actions">
        <button type="submit" rsButton variant="primary" [loading]="busy()">
          {{ submitLabel() }}
        </button>
        @if (cancellable()) {
          <button type="button" rsButton variant="ghost" (click)="cancelled.emit()">Cancel</button>
        }
      </div>
    </form>
  `,
  styleUrl: '../settings.shared.scss',
  styles: `
    :host {
      display: block;
    }
    .events {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(min(100%, 16rem), 1fr));
      gap: var(--rs-space-2);
      min-width: 0;
      margin: var(--rs-space-4) 0 0;
      padding: 0;
      border: 0;

      legend {
        display: flex;
        align-items: center;
        gap: var(--rs-space-2);
        margin-bottom: var(--rs-space-2);
        padding: 0;
        font: var(--rs-text-body-strong);
      }
    }
    .event {
      display: flex;
      align-items: flex-start;
      gap: var(--rs-space-2-5);
      min-width: 0;
      padding: var(--rs-space-2-5) var(--rs-space-3);
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius-md);
      cursor: pointer;

      &:has(input:checked) {
        border-color: var(--rs-accent-border);
        background: var(--rs-accent-soft);
      }

      input {
        flex-shrink: 0;
        width: 1rem;
        height: 1rem;
        margin: 0.125rem 0 0;
        accent-color: var(--rs-accent);
      }

      > span {
        display: grid;
        min-width: 0;
      }
    }
    .event-id {
      font: var(--rs-text-body-strong);
      font-family: var(--rs-font-mono, monospace);
      font-size: 0.8125rem;
    }
    .event-label {
      color: var(--rs-text-muted);
      font: var(--rs-text-body-sm);
    }
    .events-error {
      grid-column: 1 / -1;
      color: var(--rs-danger-fg);
      font: var(--rs-text-body-sm);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WebhookFormComponent implements OnInit {
  readonly initial = input<WebhookFormValue | null>(null);
  readonly submitLabel = input('Add endpoint');
  readonly busy = input(false);
  readonly cancellable = input(false);
  readonly testId = input('webhook-form');
  readonly saved = output<WebhookFormValue>();
  readonly cancelled = output();

  protected readonly allEvents = WEBHOOK_EVENT_TYPES;
  protected readonly labels = EVENT_LABELS;
  private static nextId = 0;
  protected readonly eventsErrorId = `webhook-events-error-${++WebhookFormComponent.nextId}`;

  protected readonly selected = signal<ReadonlySet<WebhookEventType>>(
    new Set(['ticket.created', 'ticket.resolved']),
  );
  protected readonly eventsError = signal(false);
  protected readonly formError = signal<string | null>(null);

  protected readonly form = inject(NonNullableFormBuilder).group({
    url: ['', [required, minLength(8), maxLength(2048), pattern(URL_PATTERN)]],
    description: ['', [maxLength(200)]],
  });

  ngOnInit(): void {
    const v = this.initial();
    if (v) {
      this.form.reset({ url: v.url, description: v.description });
      this.selected.set(new Set(v.events));
    }
  }

  /** Shows a refused save (field errors on the fields, anything else above the buttons). */
  showError(error: AppError): void {
    this.formError.set(applyServerErrors(this.form, error));
  }

  /** Back to the defaults after a successful create. */
  clear(): void {
    this.form.reset({ url: '', description: '' });
    this.selected.set(new Set(['ticket.created', 'ticket.resolved']));
    this.formError.set(null);
  }

  protected toggle(event: WebhookEventType, on: boolean): void {
    this.selected.update((set) => {
      const next = new Set(set);
      if (on) next.add(event);
      else next.delete(event);
      return next;
    });
    this.eventsError.set(false);
  }

  protected toggleAll(): void {
    this.selected.set(
      this.selected().size === this.allEvents.length ? new Set() : new Set(this.allEvents),
    );
    this.eventsError.set(false);
  }

  protected submit(): void {
    this.formError.set(null);
    const events = this.allEvents.filter((e) => this.selected().has(e));
    if (this.form.invalid || events.length === 0) {
      this.form.markAllAsTouched();
      this.eventsError.set(events.length === 0);
      return;
    }
    const { url, description } = this.form.getRawValue();
    this.saved.emit({ url: url.trim(), description: description.trim(), events });
  }
}
