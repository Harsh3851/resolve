import { LiveAnnouncer } from '@angular/cdk/a11y';
import { Clipboard } from '@angular/cdk/clipboard';
import {
  ChangeDetectionStrategy,
  Component,
  type OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import {
  AI_PROVIDERS,
  type AiProvider,
  type AiSettings,
  type OrderStatusTool,
  type UpdateAiSettingsRequest,
  type WidgetSettings,
  widgetSettingsSchema,
} from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { ApiClient } from '../../core/api/api-client';
import { type AppError, toAppError } from '../../core/api/app-error';
import { formatDate, formatDateTime } from '../../core/format/date';
import { AuthService } from '../../core/identity/auth.service';
import { endpoint } from '../../core/identity/endpoints';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { ConfirmService } from '../../ui/dialog/confirm.service';
import { ErrorStateComponent } from '../../ui/error-state/error-state.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { SkeletonComponent } from '../../ui/skeleton/skeleton.component';
import { ToastService } from '../../ui/toast/toast.service';
import { MembersDirectory } from '../tickets/data/members-directory';
import { AiApi } from '../ai/data/ai-api';
import { aiAnswersStatus, aiAnswersStopWarning } from './ai-answers-status';

const PROVIDER_INFO: Record<AiProvider, { label: string; text: string }> = {
  groq: {
    label: 'Groq',
    text: 'Default provider. Ticket text (with personal data masked, if redaction is on) is sent for each AI operation.',
  },
  gemini: {
    label: 'Google Gemini',
    text: 'Fallback when Groq is unavailable. On Google’s free tier, prompts and responses may be used to improve Google’s products. Only turn this on if that is acceptable for your customers’ data.',
  },
  'workers-ai': {
    label: 'Cloudflare Workers AI',
    text: 'Fallback model run by Cloudflare. Ticket text is processed by Cloudflare for each request.',
  },
};

/** The API's rule for `linkDomains` entries (a bare host with a dot and a TLD). */
const DOMAIN = /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const CATEGORY = /^[a-z][a-z0-9_]{1,39}$/;

/**
 * Settings > AI (owners and admins): consent and enablement, providers (opt-in for those
 * that may reuse data), automation switches, privacy, the triage taxonomy and rubric, the
 * order-status tool (secret shown once) and today's quota usage. A read-only line says whether
 * the chat widget's AI answers run; they are configured in Settings > Chat widget.
 */
@Component({
  selector: 'rs-ai-settings-page',
  imports: [
    BadgeComponent,
    ButtonDirective,
    CalloutComponent,
    ErrorStateComponent,
    IconComponent,
    PageHeaderComponent,
    RouterLink,
    SkeletonComponent,
  ],
  templateUrl: './ai-settings.page.html',
  styleUrls: ['./settings.shared.scss', './ai-settings.page.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AiSettingsPageComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly api = inject(AiApi);
  private readonly http = inject(ApiClient);
  private readonly toast = inject(ToastService);
  private readonly confirm = inject(ConfirmService);
  private readonly clipboard = inject(Clipboard);
  private readonly announcer = inject(LiveAnnouncer);
  private readonly directory = inject(MembersDirectory);

  protected readonly providers = AI_PROVIDERS;
  protected readonly providerInfo = PROVIDER_INFO;
  protected readonly formatDateTime = formatDateTime;

  protected readonly settings = signal<AiSettings | null>(null);
  protected readonly loadError = signal<AppError | null>(null);
  protected readonly saving = signal<string | null>(null);
  protected readonly consentChecked = signal(false);
  protected readonly categoryDraft = signal('');
  protected readonly categoryError = signal<string | null>(null);
  protected readonly domainDraft = signal('');
  protected readonly domainError = signal<string | null>(null);
  protected readonly rubric = signal('');
  protected readonly retention = signal('');
  protected readonly tool = signal<OrderStatusTool | null>(null);
  protected readonly toolUrl = signal('');
  protected readonly toolEnabled = signal(true);
  protected readonly toolTimeout = signal('5000');
  protected readonly toolRotate = signal(false);
  protected readonly toolError = signal<string | null>(null);
  protected readonly secret = signal<string | null>(null);
  protected readonly copied = signal(false);
  /** Chat widget settings for the AI answers line: undefined while loading, null if not loaded. */
  protected readonly widget = signal<WidgetSettings | null | undefined>(undefined);
  protected readonly widgetLoading = signal(false);
  /** Overlapping loads (a save while one runs): only the latest response is shown. */
  private widgetSeq = 0;

  protected readonly canTools = computed(() => {
    this.auth.role();
    return this.auth.can('tools.configure');
  });
  protected readonly canWidget = computed(() => {
    this.auth.role();
    return this.auth.can('channels.manage');
  });
  /** The "AI answers in chat" line; null while loading or for members who cannot see the widget. */
  protected readonly aiAnswers = computed(() => {
    const w = this.widget();
    return this.canWidget() && w !== undefined ? aiAnswersStatus(w) : null;
  });
  protected readonly hasRubric = computed(() => {
    const s = this.settings();
    return !!s && 'priorityRubric' in s;
  });
  protected readonly usagePct = computed(() => {
    const u = this.settings()?.usage;
    return u && u.dailyQuota > 0 ? Math.min(100, Math.round((u.used / u.dailyQuota) * 100)) : 0;
  });

  ngOnInit(): void {
    void this.load();
    const ws = this.ws();
    if (ws) void this.directory.load(ws);
  }

  /**
   * Who opted the workspace into an extra provider, and when. Opt-ins made before consents were
   * recorded have no record; `null` for providers that need no opt-in or are not opted in.
   */
  protected consentLine(provider: string): string | null {
    const s = this.settings();
    if (!s || (provider !== 'gemini' && provider !== 'workers-ai')) return null;
    const optedIn = provider === 'gemini' ? s.geminiOptIn : s.workersAiOptIn;
    const record = s.providerConsents.find((c) => c.provider === provider);
    if (!record) return optedIn ? 'Opted in (no record of who or when)' : null;
    const loaded = this.directory.members().length > 0;
    const who = record.by
      ? (this.directory.find(record.by) ?? (loaded ? 'a former member' : 'a member'))
      : 'an API key or the system';
    return `Enabled by ${who} on ${formatDate(record.at)} (consent text ${record.version})`;
  }

  private ws(): string | null {
    return this.auth.activeWorkspace()?.id ?? null;
  }

  protected async load(): Promise<void> {
    const ws = this.ws();
    if (!ws) return;
    this.loadError.set(null);
    void this.loadWidget();
    try {
      this.apply(await firstValueFrom(this.api.settings(ws)));
      if (this.canTools()) {
        const { tools } = await firstValueFrom(this.api.tools(ws));
        const t = tools[0] ?? null;
        this.tool.set(t);
        this.toolUrl.set(t?.endpointUrl ?? '');
        this.toolEnabled.set(t?.enabled ?? true);
        this.toolTimeout.set(String(t?.timeoutMs ?? 5000));
      }
    } catch (err: unknown) {
      this.loadError.set(toAppError(err));
    }
  }

  /**
   * Never fails the page: an unreadable widget shows the AI answers state as unknown (with
   * Retry, which calls this again).
   */
  protected async loadWidget(): Promise<void> {
    const ws = this.ws();
    if (!ws || !this.canWidget()) return;
    const seq = ++this.widgetSeq;
    this.widgetLoading.set(true);
    let next: WidgetSettings | null;
    try {
      next = await firstValueFrom(
        this.http.get(endpoint('getWidgetSettings', { workspaceId: ws }), widgetSettingsSchema),
      );
    } catch {
      next = null;
    }
    if (seq !== this.widgetSeq) return;
    this.widget.set(next);
    this.widgetLoading.set(false);
  }

  private apply(s: AiSettings): void {
    this.settings.set(s);
    this.rubric.set((s as { priorityRubric?: string | null }).priorityRubric ?? '');
    this.retention.set(String(s.logRetentionDays));
  }

  private async save(key: string, body: UpdateAiSettingsRequest, done: string): Promise<boolean> {
    const ws = this.ws();
    if (!ws) return false;
    this.saving.set(key);
    try {
      this.apply(await firstValueFrom(this.api.updateSettings(ws, body)));
      this.toast.success(done);
      // AI answers depend on AI being on, masking and a provider: refresh their line.
      if ('enabled' in body || 'piiRedaction' in body || 'providers' in body) {
        void this.loadWidget();
      }
      return true;
    } catch (err: unknown) {
      const error = toAppError(err);
      this.toast.error('Not saved', { description: error.message });
      // The operator switched tenant AI off since the page loaded: show that state.
      if (error.reason === 'AI_DISABLED_BY_OPERATOR') {
        this.settings.update((x) => (x ? { ...x, enabled: false, operatorAllowed: false } : x));
      }
      return false;
    } finally {
      this.saving.set(null);
    }
  }

  protected async enable(): Promise<void> {
    const s = this.settings();
    if (!s || !this.consentChecked()) return;
    await this.save(
      'enable',
      { enabled: true, consentVersion: s.currentConsentVersion },
      'AI is on for this workspace',
    );
  }

  protected async disable(): Promise<void> {
    const ok = await this.confirm.ask({
      title: 'Turn AI off?',
      message: `Triage, drafts and tool proposals stop. Existing tickets and history are kept.${aiAnswersStopWarning(this.aiAnswers())}`,
      confirmLabel: 'Turn off',
      tone: 'danger',
    });
    if (ok) await this.save('enable', { enabled: false }, 'AI is off');
  }

  protected toggle(field: 'autoTriage' | 'draftsEnabled' | 'toolsEnabled', value: boolean): void {
    void this.save(field, { [field]: value }, 'Saved');
  }

  protected async setRedaction(value: boolean, box?: HTMLInputElement): Promise<void> {
    if (!value) {
      const ok = await this.confirm.ask({
        title: 'Send personal data to AI providers?',
        message: `Names, emails, phone numbers and similar details will no longer be masked before ticket text is sent to the AI provider.${aiAnswersStopWarning(this.aiAnswers())}`,
        confirmLabel: 'Turn redaction off',
        tone: 'danger',
      });
      if (!ok) {
        if (box) box.checked = true;
        return;
      }
    }
    const saved = await this.save(
      'pii',
      { piiRedaction: value },
      value ? 'Redaction on' : 'Redaction off',
    );
    // A refused save leaves the binding unchanged: put the checkbox back by hand.
    if (!saved && box) box.checked = !value;
  }

  protected async setProvider(
    provider: AiProvider,
    on: boolean,
    box?: HTMLInputElement,
  ): Promise<void> {
    const s = this.settings();
    if (!s) return;
    // Opting in to a provider that may process data differently is a deliberate step (L1).
    if (on && provider !== 'groq') {
      const ok = await this.confirm.ask({
        title: `Allow ${PROVIDER_INFO[provider].label}?`,
        message: `${PROVIDER_INFO[provider].text}${s.piiRedaction ? '' : ' Redaction is OFF: personal data would be sent as it is.'}`,
        confirmLabel: 'Allow',
        tone: 'danger',
      });
      if (!ok) {
        // The binding did not change, so put the checkbox back by hand.
        if (box) box.checked = false;
        return;
      }
    }
    const allowed = new Set(s.providers);
    if (on) allowed.add(provider);
    else allowed.delete(provider);
    const providers = AI_PROVIDERS.filter((p) => allowed.has(p));
    if (!providers.length) {
      this.toast.error('Keep at least one provider');
      if (box) box.checked = true;
      return;
    }
    const body: UpdateAiSettingsRequest = { providers };
    if (provider === 'gemini') body.geminiOptIn = on;
    if (provider === 'workers-ai') body.workersAiOptIn = on;
    // A refused change (e.g. AI_PROVIDER_NOT_PERMITTED) leaves the binding unchanged: put the
    // checkbox back by hand, like a cancelled confirmation.
    const saved = await this.save(`provider-${provider}`, body, 'Providers saved');
    if (!saved && box) box.checked = !on;
  }

  protected saveRetention(event: Event): void {
    event.preventDefault();
    const days = Number(this.retention());
    if (!Number.isInteger(days) || days < 1 || days > 90) {
      this.toast.error('Use a whole number of days from 1 to 90');
      return;
    }
    void this.save('retention', { logRetentionDays: days }, 'Retention saved');
  }

  protected addCategory(event: Event): void {
    event.preventDefault();
    const s = this.settings();
    const value = this.categoryDraft()
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, '_');
    if (!s) return;
    if (!CATEGORY.test(value)) {
      this.categoryError.set(
        'Use 2-40 lower-case letters, digits and underscores, starting with a letter.',
      );
      return;
    }
    if (s.categories.includes(value)) {
      this.categoryError.set('That category already exists.');
      return;
    }
    if (s.categories.length >= 30) {
      this.categoryError.set('At most 30 categories.');
      return;
    }
    this.categoryError.set(null);
    this.categoryDraft.set('');
    void this.save('categories', { categories: [...s.categories, value] }, 'Categories saved');
  }

  /** Accepts "help.example.com", a pasted URL or "*.example.com"; stores the bare host. */
  protected addLinkDomain(event: Event): void {
    event.preventDefault();
    const s = this.settings();
    if (!s) return;
    const value = this.domainDraft()
      .trim()
      .toLowerCase()
      .replace(/^[a-z]+:\/\//, '')
      .replace(/^\*\./, '')
      .replace(/[/?#:].*$/, '')
      .replace(/\.$/, '');
    if (!DOMAIN.test(value)) {
      this.domainError.set('Enter a domain such as help.example.com.');
      return;
    }
    if (s.linkDomains.includes(value)) {
      this.domainError.set('That domain is already allowed.');
      return;
    }
    if (s.linkDomains.length >= 50) {
      this.domainError.set('At most 50 domains.');
      return;
    }
    this.domainError.set(null);
    this.domainDraft.set('');
    void this.save('links', { linkDomains: [...s.linkDomains, value] }, `${value} allowed`);
  }

  protected removeLinkDomain(domain: string): void {
    const s = this.settings();
    if (!s) return;
    void this.save(
      'links',
      { linkDomains: s.linkDomains.filter((d) => d !== domain) },
      `${domain} removed`,
    );
  }

  protected removeCategory(category: string): void {
    const s = this.settings();
    if (!s) return;
    if (s.categories.length <= 2) {
      this.categoryError.set('Keep at least two categories.');
      return;
    }
    void this.save(
      'categories',
      { categories: s.categories.filter((c) => c !== category) },
      `"${category}" removed`,
    );
  }

  protected saveRubric(event: Event): void {
    event.preventDefault();
    const text = this.rubric().trim();
    void this.save(
      'rubric',
      { priorityRubric: text ? text.slice(0, 1000) : null },
      'Priority guidance saved',
    );
  }

  protected async saveTool(event: Event): Promise<void> {
    event.preventDefault();
    const ws = this.ws();
    if (!ws) return;
    const url = this.toolUrl().trim();
    const timeout = Number(this.toolTimeout());
    let valid = false;
    try {
      const u = new URL(url);
      valid = (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password;
    } catch {
      valid = false;
    }
    if (!valid) {
      this.toolError.set('Enter an https:// address without a user name or password.');
      return;
    }
    if (!Number.isInteger(timeout) || timeout < 500 || timeout > 10_000) {
      this.toolError.set('Timeout: 500 to 10000 ms.');
      return;
    }
    this.toolError.set(null);
    this.saving.set('tool');
    try {
      const res = await firstValueFrom(
        this.api.upsertOrderStatusTool(ws, {
          endpointUrl: url,
          enabled: this.toolEnabled(),
          timeoutMs: timeout,
          rotateSecret: this.toolRotate(),
        }),
      );
      this.tool.set(res.tool);
      this.toolRotate.set(false);
      this.secret.set(res.signingSecret);
      this.copied.set(false);
      if (res.signingSecret) {
        void this.announcer.announce(
          'Signing secret created. Copy it now; it is shown only once.',
          'assertive',
        );
      }
      this.toast.success('Order lookup saved');
    } catch (err: unknown) {
      this.toolError.set(toAppError(err).message);
    } finally {
      this.saving.set(null);
    }
  }

  protected copySecret(): void {
    const s = this.secret();
    if (s) this.copied.set(this.clipboard.copy(s));
  }
}
