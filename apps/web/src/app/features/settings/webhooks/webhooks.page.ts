import { LiveAnnouncer } from '@angular/cdk/a11y';
import { Clipboard } from '@angular/cdk/clipboard';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  type OnInit,
  afterNextRender,
  inject,
  signal,
  viewChild,
  viewChildren,
} from '@angular/core';
import { type WebhookDelivery, type WebhookEndpoint } from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { type AppError, toAppError } from '../../../core/api/app-error';
import { formatDateTime, formatRelative } from '../../../core/format/date';
import { AuthService } from '../../../core/identity/auth.service';
import { BadgeComponent, type BadgeTone } from '../../../ui/badge/badge.component';
import { ButtonDirective } from '../../../ui/button/button.directive';
import { CalloutComponent } from '../../../ui/callout/callout.component';
import { ConfirmService } from '../../../ui/dialog/confirm.service';
import { EmptyStateComponent } from '../../../ui/empty-state/empty-state.component';
import { ErrorStateComponent } from '../../../ui/error-state/error-state.component';
import { IconComponent } from '../../../ui/icon/icon.component';
import { MenuComponent, type MenuItem } from '../../../ui/menu/menu.component';
import { PageHeaderComponent } from '../../../ui/page-header/page-header.component';
import { SkeletonComponent } from '../../../ui/skeleton/skeleton.component';
import { ToastService } from '../../../ui/toast/toast.service';
import { WebhookDeliveriesComponent, deliveryResult } from './webhook-deliveries.component';
import { WebhookFormComponent, type WebhookFormValue } from './webhook-form.component';
import { WebhooksApi } from './webhooks-api';
import { VERIFY_SNIPPET } from './verify-snippet';

/** At most this many endpoints per workspace (the API answers 409 beyond it). */
export const MAX_ENDPOINTS = 10;

type RowAction = 'edit' | 'enable' | 'disable' | 'rotate' | 'delete';

export function endpointState(e: WebhookEndpoint): { label: string; tone: BadgeTone } {
  if (e.enabled) return { label: 'Active', tone: 'success' };
  // Short on purpose (it sits in the row's action cluster); the callout below the row says why.
  return { label: 'Disabled', tone: e.disabledReason === 'manual' ? 'neutral' : 'danger' };
}

/** Why the endpoint stopped, as one sentence ("… on 01-12-2026 22:06."). */
export function disabledSentence(e: WebhookEndpoint): string {
  const why =
    e.disabledReason === 'gone'
      ? 'The receiver answered 410 Gone, so Resolve stopped sending'
      : 'Twenty deliveries in a row gave up, so Resolve stopped sending';
  return e.disabledAt ? `${why} on ${formatDateTime(e.disabledAt)}.` : `${why}.`;
}

/** The previous secret still signs (second `v1=`) until this time after a rotation. */
export function previousSecretActive(e: WebhookEndpoint, now = Date.now()): boolean {
  return !!e.previousSecretExpiresAt && Date.parse(e.previousSecretExpiresAt) > now;
}

/**
 * Settings > Webhooks (owners and admins, `webhooks.manage`): signed outbound webhooks.
 * Add an endpoint for chosen events (the signing secret is shown once), edit, pause and
 * re-enable, rotate the secret, send a test ping, read the delivery log and redeliver.
 */
@Component({
  selector: 'rs-webhooks-page',
  imports: [
    BadgeComponent,
    ButtonDirective,
    CalloutComponent,
    EmptyStateComponent,
    ErrorStateComponent,
    IconComponent,
    MenuComponent,
    PageHeaderComponent,
    SkeletonComponent,
    WebhookDeliveriesComponent,
    WebhookFormComponent,
  ],
  templateUrl: './webhooks.page.html',
  styleUrls: ['../settings.shared.scss', './webhooks.page.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WebhooksPageComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly api = inject(WebhooksApi);
  private readonly confirm = inject(ConfirmService);
  private readonly toast = inject(ToastService);
  private readonly clipboard = inject(Clipboard);
  private readonly announcer = inject(LiveAnnouncer);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  private readonly createForm = viewChild<WebhookFormComponent>('createForm');
  private readonly editForms = viewChildren<WebhookFormComponent>('editForm');
  private readonly logs = viewChildren(WebhookDeliveriesComponent);

  protected readonly max = MAX_ENDPOINTS;
  protected readonly snippet = VERIFY_SNIPPET;
  protected readonly state = endpointState;
  protected readonly previousActive = previousSecretActive;
  protected readonly disabledSentence = disabledSentence;
  protected readonly formatDateTime = formatDateTime;
  protected readonly formatRelative = formatRelative;

  protected readonly endpoints = signal<readonly WebhookEndpoint[] | null>(null);
  protected readonly loadError = signal<AppError | null>(null);
  protected readonly creating = signal(false);
  protected readonly showCreate = signal(false);
  protected readonly secret = signal<{ url: string; secret: string; rotated: boolean } | null>(
    null,
  );
  protected readonly copied = signal<'secret' | 'snippet' | null>(null);
  protected readonly editing = signal<string | null>(null);
  protected readonly saving = signal<string | null>(null);
  protected readonly busy = signal<{ id: string; action: string } | null>(null);
  protected readonly openLog = signal<string | null>(null);
  protected readonly testResults = signal<Readonly<Record<string, WebhookDelivery>>>({});

  protected workspaceId(): string {
    return this.auth.activeWorkspace()?.id ?? '';
  }

  ngOnInit(): void {
    void this.load();
  }

  protected async load(): Promise<void> {
    const ws = this.workspaceId();
    if (!ws) return;
    this.loadError.set(null);
    try {
      const { endpoints } = await firstValueFrom(this.api.list(ws));
      this.endpoints.set(endpoints);
      if (endpoints.length === 0) this.showCreate.set(true);
    } catch (err: unknown) {
      this.loadError.set(toAppError(err));
    }
  }

  protected menuItems(e: WebhookEndpoint): MenuItem<RowAction>[] {
    return [
      { id: 'edit', label: 'Edit', icon: 'pencil' },
      e.enabled
        ? { id: 'disable', label: 'Disable', icon: 'circle-pause' }
        : { id: 'enable', label: 'Enable', icon: 'circle-check' },
      { id: 'rotate', label: 'Rotate secret', icon: 'refresh-cw' },
      { id: 'delete', label: 'Delete', icon: 'trash', danger: true, separatorBefore: true },
    ];
  }

  protected onAction(e: WebhookEndpoint, action: RowAction): void {
    switch (action) {
      case 'edit':
        this.editing.set(e.id);
        this.focusLater(`[data-edit="${e.id}"] input`);
        break;
      case 'enable':
        void this.setEnabled(e, true);
        break;
      case 'disable':
        void this.setEnabled(e, false);
        break;
      case 'rotate':
        void this.rotate(e);
        break;
      case 'delete':
        void this.remove(e);
        break;
    }
  }

  protected openCreate(): void {
    this.showCreate.set(true);
    this.focusLater('[data-testid="webhook-create-form"] input');
  }

  protected async create(value: WebhookFormValue): Promise<void> {
    const ws = this.workspaceId();
    if (!ws) return;
    this.creating.set(true);
    try {
      const res = await firstValueFrom(
        this.api.create(ws, {
          url: value.url,
          events: [...value.events],
          ...(value.description ? { description: value.description } : {}),
        }),
      );
      this.endpoints.update((list) => [...(list ?? []), res.endpoint]);
      this.createForm()?.clear();
      this.showCreate.set(false);
      this.showSecret(res.endpoint.url, res.secret, false);
    } catch (err: unknown) {
      this.createForm()?.showError(toAppError(err));
    } finally {
      this.creating.set(false);
    }
  }

  protected async save(e: WebhookEndpoint, value: WebhookFormValue): Promise<void> {
    const ws = this.workspaceId();
    if (!ws) return;
    this.saving.set(e.id);
    try {
      const updated = await firstValueFrom(
        this.api.update(ws, e.id, {
          url: value.url,
          description: value.description || null,
          events: [...value.events],
        }),
      );
      this.replace(updated);
      this.editing.set(null);
      this.toast.success('Endpoint updated');
    } catch (err: unknown) {
      this.editForms()
        .find((f) => f.testId() === `webhook-edit-${e.id}`)
        ?.showError(toAppError(err));
    } finally {
      this.saving.set(null);
    }
  }

  protected async setEnabled(e: WebhookEndpoint, enabled: boolean): Promise<void> {
    const ws = this.workspaceId();
    if (!ws) return;
    this.busy.set({ id: e.id, action: 'enable' });
    try {
      this.replace(await firstValueFrom(this.api.update(ws, e.id, { enabled })));
      this.toast.success(
        enabled ? 'Endpoint enabled' : 'Endpoint disabled',
        enabled
          ? { description: 'Its failure count was reset. New events are delivered again.' }
          : { description: 'No events are sent to it until you enable it again.' },
      );
    } catch (err: unknown) {
      this.toast.error('Not changed', { description: toAppError(err).message });
    } finally {
      this.busy.set(null);
    }
  }

  protected async rotate(e: WebhookEndpoint): Promise<void> {
    const ws = this.workspaceId();
    if (!ws) return;
    const ok = await this.confirm.ask({
      title: 'Rotate the signing secret?',
      message:
        'A new secret is shown once. For 24 hours requests carry two signatures (new and old), so you can deploy the new secret to your receiver without dropping events.',
      confirmLabel: 'Rotate secret',
    });
    if (!ok) return;
    this.busy.set({ id: e.id, action: 'rotate' });
    try {
      const res = await firstValueFrom(this.api.rotate(ws, e.id));
      this.replace(res.endpoint);
      this.showSecret(res.endpoint.url, res.secret, true);
    } catch (err: unknown) {
      this.toast.error('Secret not rotated', { description: toAppError(err).message });
    } finally {
      this.busy.set(null);
    }
  }

  protected async remove(e: WebhookEndpoint): Promise<void> {
    const ws = this.workspaceId();
    if (!ws) return;
    const ok = await this.confirm.ask({
      title: 'Delete this endpoint?',
      message: `${e.url} stops receiving events at once, and deliveries still waiting are dropped. This cannot be undone.`,
      confirmLabel: 'Delete endpoint',
      tone: 'danger',
    });
    if (!ok) return;
    this.busy.set({ id: e.id, action: 'delete' });
    try {
      await firstValueFrom(this.api.delete(ws, e.id));
      this.endpoints.update((list) => list?.filter((x) => x.id !== e.id) ?? null);
      if (this.openLog() === e.id) this.openLog.set(null);
      this.toast.success('Endpoint deleted');
    } catch (err: unknown) {
      this.toast.error('Endpoint not deleted', { description: toAppError(err).message });
    } finally {
      this.busy.set(null);
    }
  }

  protected async test(e: WebhookEndpoint): Promise<void> {
    const ws = this.workspaceId();
    if (!ws) return;
    this.busy.set({ id: e.id, action: 'test' });
    try {
      const { delivery } = await firstValueFrom(this.api.test(ws, e.id));
      this.testResults.update((all) => ({ ...all, [e.id]: delivery }));
      void this.announcer.announce(
        delivery.status === 'succeeded'
          ? `Test ping delivered: ${deliveryResult(delivery)}`
          : `Test ping failed: ${deliveryResult(delivery)}`,
        'polite',
      );
      await this.logs()
        .find((l) => l.endpointId() === e.id)
        ?.reload();
    } catch (err: unknown) {
      this.toast.error('Test not sent', { description: toAppError(err).message });
    } finally {
      this.busy.set(null);
    }
  }

  protected toggleLog(e: WebhookEndpoint): void {
    this.openLog.set(this.openLog() === e.id ? null : e.id);
  }

  protected isBusy(e: WebhookEndpoint, action: string): boolean {
    const b = this.busy();
    return !!b && b.id === e.id && b.action === action;
  }

  protected testResult = (e: WebhookEndpoint): WebhookDelivery | null =>
    this.testResults()[e.id] ?? null;

  protected resultText = deliveryResult;

  protected copy(what: 'secret' | 'snippet'): void {
    const text = what === 'secret' ? this.secret()?.secret : this.snippet;
    if (!text) return;
    const ok = this.clipboard.copy(text);
    this.copied.set(ok ? what : null);
    if (!ok)
      this.toast.error('Copying did not work here', {
        description: 'Select the text and copy it by hand.',
      });
  }

  protected dismissSecret(): void {
    this.secret.set(null);
    this.copied.set(null);
  }

  private showSecret(url: string, secret: string, rotated: boolean): void {
    this.secret.set({ url, secret, rotated });
    this.copied.set(null);
    this.focusLater('#webhook-secret-title');
    void this.announcer.announce(
      `${rotated ? 'New signing secret' : 'Endpoint added'}. Copy the signing secret now; it is shown only once.`,
      'assertive',
    );
  }

  private replace(updated: WebhookEndpoint): void {
    this.endpoints.update((list) => list?.map((x) => (x.id === updated.id ? updated : x)) ?? null);
  }

  private focusLater(selector: string): void {
    afterNextRender(
      () => {
        this.host.nativeElement.querySelector<HTMLElement>(selector)?.focus();
      },
      { injector: this.injector },
    );
  }
}
