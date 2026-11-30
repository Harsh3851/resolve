import { LiveAnnouncer } from '@angular/cdk/a11y';
import { Clipboard } from '@angular/cdk/clipboard';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  type OnInit,
  afterNextRender,
  computed,
  inject,
  signal,
} from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import {
  type Channel,
  type ChannelSecrets,
  type CreateChannelRequest,
  type WebhookProvider,
} from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { type AppError, toAppError } from '../../core/api/app-error';
import { formatDate } from '../../core/format/date';
import { AuthService } from '../../core/identity/auth.service';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { ConfirmService } from '../../ui/dialog/confirm.service';
import { EmptyStateComponent } from '../../ui/empty-state/empty-state.component';
import { ErrorStateComponent } from '../../ui/error-state/error-state.component';
import { applyServerErrors } from '../../ui/forms/server-errors';
import { TextFieldComponent } from '../../ui/forms/text-field.component';
import { email, maxLength, minLength, pattern, required } from '../../ui/forms/validators';
import { IconComponent } from '../../ui/icon/icon.component';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { SkeletonComponent } from '../../ui/skeleton/skeleton.component';
import { ToastService } from '../../ui/toast/toast.service';
import { TicketApi } from '../tickets/data/ticket-api';

export type ChannelMethod = 'inbox' | WebhookProvider;

export const PROVIDER_LABELS: Record<WebhookProvider, string> = {
  postmark: 'Postmark',
  sendgrid: 'SendGrid',
  mailgun: 'Mailgun',
};

/** Shown once after creating or rotating: what to paste where. */
interface Issued {
  readonly channel: Channel;
  readonly secrets: ChannelSecrets;
  readonly rotated: boolean;
}

/** Mirrors the shared `addressKeySchema`: 3-48 lower-case letters, digits and hyphens. */
const ADDRESS_KEY = /^[a-z0-9](?:[a-z0-9]|--?(?=[a-z0-9])){2,47}$/;

/**
 * Email channels: each one is a support address. The free path is the shared inbox
 * (forward your support mailbox to the plus-address); paid providers post inbound mail to a
 * secret webhook URL. Webhook URL and credentials are shown exactly once.
 */
@Component({
  selector: 'rs-channels-page',
  imports: [
    ReactiveFormsModule,
    RouterLink,
    BadgeComponent,
    ButtonDirective,
    CalloutComponent,
    EmptyStateComponent,
    ErrorStateComponent,
    IconComponent,
    PageHeaderComponent,
    SkeletonComponent,
    TextFieldComponent,
  ],
  templateUrl: './channels.page.html',
  styleUrls: ['./settings.shared.scss', './channels.page.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ChannelsPageComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly api = inject(TicketApi);
  private readonly confirm = inject(ConfirmService);
  private readonly toast = inject(ToastService);
  private readonly clipboard = inject(Clipboard);
  private readonly announcer = inject(LiveAnnouncer);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  protected readonly formatDate = formatDate;
  protected readonly providerLabels = PROVIDER_LABELS;
  protected readonly verified = this.auth.emailVerified;

  protected readonly channels = signal<readonly Channel[] | null>(null);
  protected readonly loadError = signal<AppError | null>(null);
  protected readonly method = signal<ChannelMethod>('inbox');
  protected readonly creating = signal(false);
  protected readonly formError = signal<string | null>(null);
  protected readonly issued = signal<Issued | null>(null);
  protected readonly copied = signal<string | null>(null);
  protected readonly busy = signal<string | null>(null);

  protected readonly methods: readonly { id: ChannelMethod; label: string; text: string }[] = [
    {
      id: 'inbox',
      label: 'Shared inbox (free)',
      text: 'Forward your support mailbox to a plus-address of the shared Gmail inbox; Resolve reads it over IMAP.',
    },
    {
      id: 'postmark',
      label: 'Postmark',
      text: 'Postmark posts each inbound email to a secret webhook URL with basic auth.',
    },
    {
      id: 'sendgrid',
      label: 'SendGrid',
      text: 'SendGrid Inbound Parse posts mail to a secret webhook URL (basic auth optional).',
    },
    {
      id: 'mailgun',
      label: 'Mailgun',
      text: 'A Mailgun route forwards mail to a secret webhook URL; each request is signature-checked.',
    },
  ];

  protected readonly form = inject(NonNullableFormBuilder).group({
    name: ['', [required, maxLength(100)]],
    addressKey: ['', [maxLength(48), pattern(ADDRESS_KEY)]],
    providerAddress: ['', [email, maxLength(254)]],
    mailgunSigningKey: ['', [minLength(16), maxLength(256)]],
    basicAuth: [false],
  });

  protected readonly isWebhook = computed(() => this.method() !== 'inbox');
  /** A vanity key must be the workspace slug or start with `<slug>--` (API rule). */
  protected readonly keyHint = computed(() => {
    const slug = this.auth.activeWorkspace()?.slug ?? 'your-workspace';
    return `Optional vanity key: "${slug}" or "${slug}--team". A random key is used when empty.`;
  });

  ngOnInit(): void {
    void this.load();
  }

  protected async load(): Promise<void> {
    const ws = this.auth.activeWorkspace()?.id;
    if (!ws) return;
    this.loadError.set(null);
    try {
      const { channels } = await firstValueFrom(this.api.channels(ws));
      this.channels.set(channels);
    } catch (err: unknown) {
      this.loadError.set(toAppError(err));
    }
  }

  protected setMethod(method: ChannelMethod): void {
    this.method.set(method);
    this.formError.set(null);
  }

  protected async create(): Promise<void> {
    const ws = this.auth.activeWorkspace()?.id;
    this.formError.set(null);
    if (!ws) return;
    const v = this.form.getRawValue();
    const method = this.method();
    const signingKey = this.form.controls.mailgunSigningKey;
    if (method === 'mailgun' && !v.mailgunSigningKey.trim()) {
      signingKey.setErrors({ server: 'Enter the Mailgun HTTP webhook signing key' });
    }
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }
    const body: CreateChannelRequest = {
      name: v.name.trim(),
      ...(v.addressKey.trim() ? { addressKey: v.addressKey.trim() } : {}),
      webhookProvider: method === 'inbox' ? null : method,
      ...(method !== 'inbox' && v.providerAddress.trim()
        ? { providerAddress: v.providerAddress.trim() }
        : {}),
      ...(method === 'mailgun' ? { mailgunSigningKey: v.mailgunSigningKey.trim() } : {}),
      basicAuth: method === 'sendgrid' ? v.basicAuth : false,
    };
    this.creating.set(true);
    try {
      const res = await firstValueFrom(this.api.createChannel(ws, body));
      this.channels.update((list) => [...(list ?? []), res.channel]);
      this.form.reset();
      this.method.set('inbox');
      this.showIssued({ ...res, rotated: false });
    } catch (err: unknown) {
      const error = toAppError(err);
      if (error.reason === 'ADDRESS_KEY_TAKEN') {
        this.form.controls.addressKey.setErrors({ server: 'That address key is already in use' });
        this.form.controls.addressKey.markAsTouched();
      } else {
        this.formError.set(applyServerErrors(this.form, error));
      }
    } finally {
      this.creating.set(false);
    }
  }

  private showIssued(issued: Issued): void {
    this.issued.set(issued);
    this.copied.set(null);
    afterNextRender(
      () => {
        this.host.nativeElement.querySelector<HTMLElement>('#issued-title')?.focus();
      },
      { injector: this.injector },
    );
    const secretNote = issued.secrets.webhookUrl
      ? ' Copy the webhook details now; they are shown only once.'
      : '';
    void this.announcer.announce(
      `${issued.rotated ? 'New secrets issued for' : 'Channel created:'} ${issued.channel.name}.${secretNote}`,
      'assertive',
    );
  }

  protected copy(label: string, value: string): void {
    const ok = this.clipboard.copy(value);
    this.copied.set(ok ? label : null);
    if (!ok)
      this.toast.error('Copying did not work', {
        description: 'Select the text and copy it by hand.',
      });
  }

  protected dismissIssued(): void {
    this.issued.set(null);
  }

  protected async rotate(channel: Channel): Promise<void> {
    const ws = this.auth.activeWorkspace()?.id;
    if (!ws) return;
    const ok = await this.confirm.ask({
      title: `Issue new secrets for "${channel.name}"?`,
      message:
        'The current webhook URL and password stop working at once. Update the provider settings straight after.',
      confirmLabel: 'Rotate secrets',
      tone: 'danger',
    });
    if (!ok) return;
    this.busy.set(channel.id);
    try {
      const res = await firstValueFrom(this.api.rotateChannel(ws, channel.id));
      this.channels.update(
        (list) => list?.map((c) => (c.id === channel.id ? res.channel : c)) ?? null,
      );
      this.showIssued({ ...res, rotated: true });
    } catch (err: unknown) {
      this.toast.error('Secrets not rotated', { description: toAppError(err).message });
    } finally {
      this.busy.set(null);
    }
  }

  protected async remove(channel: Channel): Promise<void> {
    const ws = this.auth.activeWorkspace()?.id;
    if (!ws) return;
    const ok = await this.confirm.ask({
      title: `Disconnect "${channel.name}"?`,
      message:
        'Mail sent to this address is dropped from now on. Existing tickets stay. This cannot be undone.',
      confirmLabel: 'Disconnect',
      tone: 'danger',
    });
    if (!ok) return;
    this.busy.set(channel.id);
    try {
      await firstValueFrom(this.api.deleteChannel(ws, channel.id));
      this.channels.update((list) => list?.filter((c) => c.id !== channel.id) ?? null);
      if (this.issued()?.channel.id === channel.id) this.issued.set(null);
      this.toast.success(`"${channel.name}" disconnected`);
    } catch (err: unknown) {
      this.toast.error('Channel not disconnected', { description: toAppError(err).message });
    } finally {
      this.busy.set(null);
    }
  }
}
