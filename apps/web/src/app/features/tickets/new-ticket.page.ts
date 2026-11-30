import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { type TicketPriority } from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { toAppError } from '../../core/api/app-error';
import { AuthService } from '../../core/identity/auth.service';
import { PRIORITY_STYLES, TICKET_PRIORITIES } from '../../ui/badge/ticket-states';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { type SelectOption, SelectComponent } from '../../ui/forms/select.component';
import { applyServerErrors } from '../../ui/forms/server-errors';
import { TextFieldComponent } from '../../ui/forms/text-field.component';
import { TextareaComponent } from '../../ui/forms/textarea.component';
import { email, maxLength, required } from '../../ui/forms/validators';
import { IconComponent } from '../../ui/icon/icon.component';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { ToastService } from '../../ui/toast/toast.service';
import { normaliseTag } from './data/ticket-filters';
import { TicketApi } from './data/ticket-api';

/** Opens a ticket on a customer's behalf (phone call, chat elsewhere); agents and above. */
@Component({
  selector: 'rs-new-ticket-page',
  imports: [
    ReactiveFormsModule,
    RouterLink,
    ButtonDirective,
    CalloutComponent,
    IconComponent,
    PageHeaderComponent,
    SelectComponent,
    TextFieldComponent,
    TextareaComponent,
  ],
  template: `
    <div class="rs-page">
      <rs-page-header
        heading="New ticket"
        description="Record a request on a customer's behalf. Their message becomes the first entry in the thread; nothing is emailed until you reply."
      >
        <a rsPageActions rsButton variant="ghost" routerLink="/inbox">
          <rs-icon name="arrow-left" /> Inbox
        </a>
      </rs-page-header>
      <form
        class="form"
        [formGroup]="form"
        (ngSubmit)="submit()"
        novalidate
        data-testid="new-ticket-form"
      >
        <rs-text-field
          formControlName="subject"
          label="Subject"
          placeholder="Cannot sign in to the app"
        />
        <div class="pair">
          <rs-text-field
            formControlName="email"
            type="email"
            label="Customer email"
            autocomplete="off"
            placeholder="customer@example.com"
          />
          <rs-text-field formControlName="name" label="Customer name" [optional]="true" />
        </div>
        <rs-textarea
          formControlName="text"
          label="Customer's message"
          [rows]="6"
          [maxLength]="50000"
        />
        <div class="pair">
          <rs-select formControlName="priority" label="Priority" [options]="priorities" />
          <rs-text-field
            formControlName="tags"
            label="Tags"
            [optional]="true"
            hint="Separate with commas, e.g. billing, refund"
          />
        </div>
        @if (formError(); as message) {
          <rs-callout tone="danger" [live]="true">{{ message }}</rs-callout>
        }
        <div class="actions">
          <button type="submit" rsButton variant="primary" [loading]="saving()">
            Create ticket
          </button>
          <a rsButton variant="ghost" routerLink="/inbox">Cancel</a>
        </div>
      </form>
    </div>
  `,
  styles: `
    .form {
      display: grid;
      gap: var(--rs-space-4);
      max-width: 44rem;
    }
    .pair {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr));
      gap: var(--rs-space-4);
    }
    .actions {
      display: flex;
      gap: var(--rs-space-2);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NewTicketPageComponent {
  private readonly auth = inject(AuthService);
  private readonly api = inject(TicketApi);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);

  protected readonly priorities: readonly SelectOption[] = TICKET_PRIORITIES.map((p) => ({
    value: p,
    label: PRIORITY_STYLES[p].label,
  }));
  protected readonly saving = signal(false);
  protected readonly formError = signal<string | null>(null);

  protected readonly form = inject(NonNullableFormBuilder).group({
    subject: ['', [required, maxLength(250)]],
    email: ['', [required, email, maxLength(254)]],
    name: ['', [maxLength(100)]],
    text: ['', [required, maxLength(50_000)]],
    priority: ['normal'],
    tags: [''],
  });

  protected async submit(): Promise<void> {
    const ws = this.auth.activeWorkspace()?.id;
    this.formError.set(null);
    if (!ws) return;
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }
    const v = this.form.getRawValue();
    const rawTags = v.tags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    const tags = rawTags.map(normaliseTag);
    if (tags.some((t) => t === null) || tags.length > 20) {
      this.form.controls.tags.setErrors({
        server: 'Up to 20 tags of 1-40 letters, digits, spaces, - _ :',
      });
      this.form.controls.tags.markAsTouched();
      return;
    }
    this.saving.set(true);
    try {
      const ticket = await firstValueFrom(
        this.api.create(ws, {
          subject: v.subject.trim(),
          customer: { email: v.email.trim(), ...(v.name.trim() ? { name: v.name.trim() } : {}) },
          text: v.text,
          priority: v.priority as TicketPriority,
          tags: tags.filter((t): t is string => t !== null),
          assigneeId: null,
        }),
      );
      this.toast.success(`Ticket #${ticket.number} created`);
      await this.router.navigate(['/tickets', ticket.id]);
    } catch (err: unknown) {
      this.formError.set(applyServerErrors(this.form, toAppError(err)));
    } finally {
      this.saving.set(false);
    }
  }
}
