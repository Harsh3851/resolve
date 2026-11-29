import { LiveAnnouncer } from '@angular/cdk/a11y';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  type OnInit,
  afterNextRender,
  inject,
  signal,
} from '@angular/core';
import { Clipboard } from '@angular/cdk/clipboard';
import { NonNullableFormBuilder, ReactiveFormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { API_KEY_SCOPES, type ApiKey, type ApiKeyScope } from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { type AppError, toAppError } from '../../core/api/app-error';
import { formatDate, formatRelative } from '../../core/format/date';
import { AuthService } from '../../core/identity/auth.service';
import { WorkspaceApi } from '../../core/identity/workspace-api';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { ConfirmService } from '../../ui/dialog/confirm.service';
import { EmptyStateComponent } from '../../ui/empty-state/empty-state.component';
import { ErrorStateComponent } from '../../ui/error-state/error-state.component';
import { TextFieldComponent } from '../../ui/forms/text-field.component';
import { applyServerErrors } from '../../ui/forms/server-errors';
import { maxLength, required } from '../../ui/forms/validators';
import { IconComponent } from '../../ui/icon/icon.component';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { SkeletonComponent } from '../../ui/skeleton/skeleton.component';
import { ToastService } from '../../ui/toast/toast.service';

export const SCOPE_LABELS: Record<ApiKeyScope, string> = {
  'workspace.read': 'Read workspace details',
  'members.read': 'Read members',
  'tickets.read': 'Read tickets',
  'tickets.update': 'Update tickets',
  'messages.reply': 'Reply to tickets',
  'kb.read': 'Read knowledge',
  'kb.write': 'Write knowledge',
  'analytics.read': 'Read analytics',
};

@Component({
  selector: 'rs-api-keys-page',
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
  templateUrl: './api-keys.page.html',
  styleUrls: ['./settings.shared.scss', './api-keys.page.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ApiKeysPageComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly api = inject(WorkspaceApi);
  private readonly confirm = inject(ConfirmService);
  private readonly toast = inject(ToastService);
  private readonly clipboard = inject(Clipboard);

  protected readonly scopes = API_KEY_SCOPES;
  protected readonly scopeLabels = SCOPE_LABELS;
  protected readonly formatDate = formatDate;
  protected readonly formatRelative = formatRelative;

  protected readonly keys = signal<readonly ApiKey[] | null>(null);
  protected readonly loadError = signal<AppError | null>(null);
  protected readonly creating = signal(false);
  protected readonly formError = signal<string | null>(null);
  protected readonly selectedScopes = signal<ReadonlySet<ApiKeyScope>>(new Set(['workspace.read']));
  protected readonly scopeError = signal(false);
  protected readonly created = signal<{ name: string; secret: string } | null>(null);
  protected readonly copied = signal(false);
  protected readonly copyFailed = signal(false);
  private readonly announcer = inject(LiveAnnouncer);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  protected readonly revoking = signal<string | null>(null);
  protected readonly nextBefore = signal<string | null>(null);
  protected readonly loadingMore = signal(false);
  /** The API refuses key creation until the email is confirmed (403 EMAIL_NOT_VERIFIED). */
  protected readonly verified = this.auth.emailVerified;

  protected readonly form = inject(NonNullableFormBuilder).group({
    name: ['', [required, maxLength(100)]],
  });

  /** Only the newest load may apply its result (no stale responses after quick changes). */
  private loadSeq = 0;

  ngOnInit(): void {
    void this.load();
  }

  protected async load(): Promise<void> {
    const id = this.auth.activeWorkspace()?.id;
    if (!id) return;
    this.loadError.set(null);
    const seq = ++this.loadSeq;
    try {
      // Newest first, as the API pages them; revoked keys show their state inline.
      const page = await firstValueFrom(this.api.apiKeys(id));
      if (seq !== this.loadSeq) return;
      this.keys.set(page.apiKeys);
      this.nextBefore.set(page.nextBefore ?? null);
    } catch (err: unknown) {
      if (seq === this.loadSeq) this.loadError.set(toAppError(err));
    }
  }

  protected async loadMore(): Promise<void> {
    const id = this.auth.activeWorkspace()?.id;
    const before = this.nextBefore();
    if (!id || !before) return;
    this.loadingMore.set(true);
    try {
      const page = await firstValueFrom(this.api.apiKeys(id, before));
      this.keys.update((list) => [...(list ?? []), ...page.apiKeys]);
      this.nextBefore.set(page.nextBefore ?? null);
    } catch (err: unknown) {
      this.toast.error('Could not load more keys', { description: toAppError(err).message });
    } finally {
      this.loadingMore.set(false);
    }
  }

  protected toggleScope(scope: ApiKeyScope, checked: boolean): void {
    this.selectedScopes.update((set) => {
      const next = new Set(set);
      if (checked) next.add(scope);
      else next.delete(scope);
      return next;
    });
    this.scopeError.set(false);
  }

  protected async create(): Promise<void> {
    const id = this.auth.activeWorkspace()?.id;
    this.formError.set(null);
    if (!id) return;
    const scopes = API_KEY_SCOPES.filter((s) => this.selectedScopes().has(s));
    if (this.form.invalid || scopes.length === 0) {
      this.form.markAllAsTouched();
      this.scopeError.set(scopes.length === 0);
      return;
    }
    this.creating.set(true);
    try {
      const result = await firstValueFrom(
        this.api.createApiKey(id, { name: this.form.getRawValue().name, scopes }),
      );
      this.created.set({ name: result.apiKey.name, secret: result.secret });
      this.copied.set(false);
      this.copyFailed.set(false);
      // The secret is shown once: take focus there and say so.
      afterNextRender(
        () => {
          this.host.nativeElement.querySelector<HTMLElement>('#secret-title')?.focus();
        },
        { injector: this.injector },
      );
      void this.announcer.announce(
        `Key ${result.apiKey.name} created. Copy the secret now; it is shown only once.`,
        'assertive',
      );
      this.keys.update((list) => [result.apiKey, ...(list ?? [])]);
      this.form.reset();
      this.selectedScopes.set(new Set(['workspace.read']));
    } catch (err: unknown) {
      this.formError.set(applyServerErrors(this.form, toAppError(err)));
    } finally {
      this.creating.set(false);
    }
  }

  protected copySecret(): void {
    const secret = this.created()?.secret;
    if (!secret) return;
    const ok = this.clipboard.copy(secret);
    this.copied.set(ok);
    this.copyFailed.set(!ok);
  }

  protected dismissSecret(): void {
    this.created.set(null);
  }

  protected async revoke(key: ApiKey): Promise<void> {
    const id = this.auth.activeWorkspace()?.id;
    if (!id) return;
    const ok = await this.confirm.ask({
      title: `Revoke "${key.name}"?`,
      message: 'Requests using this key fail immediately. This cannot be undone.',
      confirmLabel: 'Revoke key',
      tone: 'danger',
    });
    if (!ok) return;
    this.revoking.set(key.id);
    try {
      await firstValueFrom(this.api.revokeApiKey(id, key.id));
      const now = new Date().toISOString();
      this.keys.update(
        (list) => list?.map((k) => (k.id === key.id ? { ...k, revokedAt: now } : k)) ?? null,
      );
      this.toast.success(`"${key.name}" revoked`);
    } catch (err: unknown) {
      this.toast.error('Key not revoked', { description: toAppError(err).message });
      await this.load();
    } finally {
      this.revoking.set(null);
    }
  }
}
