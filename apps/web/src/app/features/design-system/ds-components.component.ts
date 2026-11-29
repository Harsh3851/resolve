import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule } from '@angular/forms';
import { MatTooltip } from '@angular/material/tooltip';
import { ROLES } from '@resolve/shared';
import { type AppError, userMessageFor } from '../../core/api/app-error';
import { AvatarStackComponent } from '../../ui/avatar/avatar-stack.component';
import { AvatarComponent } from '../../ui/avatar/avatar.component';
import { BadgeComponent, type BadgeTone } from '../../ui/badge/badge.component';
import {
  PriorityBadgeComponent,
  SentimentBadgeComponent,
  SlaBadgeComponent,
  StatusBadgeComponent,
} from '../../ui/badge/state-badges.component';
import {
  SENTIMENTS,
  SLA_STATES,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
} from '../../ui/badge/ticket-states';
import { ButtonDirective, IconButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { ConfirmService } from '../../ui/dialog/confirm.service';
import { EmptyStateComponent } from '../../ui/empty-state/empty-state.component';
import { ErrorStateComponent } from '../../ui/error-state/error-state.component';
import { type SelectOption, SelectComponent } from '../../ui/forms/select.component';
import { TextFieldComponent } from '../../ui/forms/text-field.component';
import { TextareaComponent } from '../../ui/forms/textarea.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { KbdComponent } from '../../ui/kbd/kbd.component';
import { MenuComponent, type MenuItem } from '../../ui/menu/menu.component';
import { SkeletonComponent } from '../../ui/skeleton/skeleton.component';
import { ToastService } from '../../ui/toast/toast.service';
import { DsSectionComponent, DsSpecimenComponent } from './ds-section.component';
import { email, maxLength, minLength, required } from '../../ui/forms/validators';

type DemoMenuAction = 'assign' | 'snooze' | 'merge' | 'delete';

/** Actions, forms, status and feedback components with every state, for review. */
@Component({
  selector: 'rs-ds-components',
  imports: [
    ReactiveFormsModule,
    MatTooltip,
    AvatarComponent,
    AvatarStackComponent,
    BadgeComponent,
    PriorityBadgeComponent,
    StatusBadgeComponent,
    SentimentBadgeComponent,
    SlaBadgeComponent,
    ButtonDirective,
    IconButtonDirective,
    CalloutComponent,
    EmptyStateComponent,
    ErrorStateComponent,
    SelectComponent,
    TextFieldComponent,
    TextareaComponent,
    IconComponent,
    KbdComponent,
    MenuComponent,
    SkeletonComponent,
    DsSectionComponent,
    DsSpecimenComponent,
  ],
  templateUrl: './ds-components.component.html',
  styleUrl: './ds-components.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DsComponentsComponent {
  private readonly toast = inject(ToastService);
  private readonly confirm = inject(ConfirmService);

  protected readonly loading = signal(false);
  protected readonly priorities = TICKET_PRIORITIES;
  protected readonly statuses = TICKET_STATUSES;
  protected readonly sentiments = SENTIMENTS;
  protected readonly slaStates = SLA_STATES;
  protected readonly tones: readonly BadgeTone[] = [
    'neutral',
    'accent',
    'info',
    'success',
    'warning',
    'orange',
    'danger',
  ];
  /** Avatar specimens use the workspace role names; the gallery shows no invented people. */
  protected readonly roleNames = ROLES.map((r) => `${r.charAt(0).toUpperCase()}${r.slice(1)}`);
  protected readonly lastMenuAction = signal<string | null>(null);

  protected readonly menuItems: readonly MenuItem<DemoMenuAction>[] = [
    { id: 'assign', label: 'Assign to me', icon: 'user', shortcut: 'A' },
    { id: 'snooze', label: 'Snooze', icon: 'clock', shortcut: 'H' },
    { id: 'merge', label: 'Merge', icon: 'layers', disabled: true },
    { id: 'delete', label: 'Delete', icon: 'trash', danger: true, separatorBefore: true },
  ];

  protected readonly priorityOptions: readonly SelectOption[] = TICKET_PRIORITIES.map((p) => ({
    value: p,
    label: `${p.charAt(0).toUpperCase()}${p.slice(1)}`,
  }));

  protected readonly form = inject(NonNullableFormBuilder).group({
    subject: ['', [required, maxLength(120)]],
    email: ['not-an-email', [required, email]],
    password: ['', [required, minLength(10)]],
    priority: ['', [required]],
    note: ['', [maxLength(280)]],
    locked: [{ value: 'Read-only value', disabled: true }],
  });

  protected readonly errors: readonly { label: string; error: AppError }[] = [
    {
      label: 'Server error (5xx) with request ID',
      error: {
        kind: 'server',
        status: 500,
        code: 'INTERNAL',
        reason: null,
        retryAfterSeconds: null,
        message: userMessageFor('INTERNAL', 'server'),
        requestId: 'req-7f3a9c2e',
        details: [],
      },
    },
    {
      label: 'Offline',
      error: {
        kind: 'offline',
        status: null,
        code: null,
        reason: null,
        retryAfterSeconds: null,
        message: userMessageFor(null, 'offline'),
        requestId: null,
        details: [],
      },
    },
  ];

  constructor() {
    // The email field starts touched so its error state is visible without interaction.
    this.form.controls.email.markAsTouched();
  }

  protected validateForm(): void {
    this.form.markAllAsTouched();
  }

  protected resetForm(): void {
    this.form.reset();
  }

  protected simulateLoading(): void {
    this.loading.set(true);
    setTimeout(() => {
      this.loading.set(false);
    }, 1800);
  }

  protected onMenu(action: DemoMenuAction): void {
    this.lastMenuAction.set(this.menuItems.find((i) => i.id === action)?.label ?? action);
  }

  protected showToast(kind: 'success' | 'info' | 'error' | 'action'): void {
    switch (kind) {
      case 'success':
        this.toast.success('Preferences saved', {
          description: 'Toasts confirm what you just did.',
        });
        break;
      case 'info':
        this.toast.info('Heads up', { description: 'Hover or focus a toast to pause its timer.' });
        break;
      case 'error':
        this.toast.error('Could not save', {
          description: 'Errors stay longer and are announced assertively.',
        });
        break;
      case 'action':
        this.toast.show('Specimen archived', {
          description: 'Toasts with an action stay until dismissed.',
          action: {
            label: 'Undo',
            run: () => {
              this.toast.success('Restored');
            },
          },
        });
        break;
    }
  }

  protected async openConfirm(tone: 'default' | 'danger'): Promise<void> {
    const ok = await this.confirm.ask(
      tone === 'danger'
        ? {
            title: 'Delete this specimen?',
            message: 'Destructive confirmations use the danger tone and start focused on Cancel.',
            confirmLabel: 'Delete',
            tone: 'danger',
          }
        : {
            title: 'Apply changes?',
            message: 'Esc, the backdrop and Cancel all dismiss without confirming.',
            confirmLabel: 'Apply',
          },
    );
    this.toast.show(ok ? 'Confirmed' : 'Cancelled', { tone: ok ? 'success' : 'neutral' });
  }
}
