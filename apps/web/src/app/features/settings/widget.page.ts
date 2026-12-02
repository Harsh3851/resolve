import { LiveAnnouncer } from '@angular/cdk/a11y';
import { Clipboard } from '@angular/cdk/clipboard';
import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  type OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import {
  WIDGET_MAX_ORIGINS,
  type UpdateWidgetSettingsRequest,
  type WidgetIdentityMode,
  type WidgetSettings,
  widgetSettingsSchema,
  widgetIdentitySecretResponseSchema,
} from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { ApiClient } from '../../core/api/api-client';
import { type AppError, toAppError } from '../../core/api/app-error';
import { formatDateTime } from '../../core/format/date';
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
import { WidgetAiAnswersComponent } from './widget-ai-answers.component';

/** WCAG relative luminance of #rrggbb. */
function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r, g, b] = c.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as [
    number,
    number,
    number,
  ];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Contrast of white text on the accent colour (the widget's launcher and buttons). */
export function contrastOnAccent(hex: string): number {
  return 1.05 / (luminance(hex) + 0.05);
}

/** The server's appearance values (the Appearance form resets only when these change). */
export function appearanceKey(s: WidgetSettings): string {
  return JSON.stringify([
    s.title,
    s.greeting,
    s.accentColor,
    s.position,
    s.locale,
    s.kbSuggestions,
  ]);
}

/** Mirrors the API's origin rule (https, or http for localhost; no path, query or wildcard). */
export function normaliseOrigin(raw: string): string | null {
  const value = raw.trim();
  if (!value || value.includes('*')) return null;
  try {
    const url = new URL(value);
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return null;
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.pathname !== '/' && url.pathname !== '') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Settings > Chat widget (`channels.manage`): enable, allowed origins, appearance with a live
 * preview, the install snippet and key rotation, and identity verification (secret shown
 * once, expiring signature sample).
 */
@Component({
  selector: 'rs-widget-page',
  imports: [
    BadgeComponent,
    ButtonDirective,
    CalloutComponent,
    ErrorStateComponent,
    IconComponent,
    PageHeaderComponent,
    SkeletonComponent,
    WidgetAiAnswersComponent,
  ],
  templateUrl: './widget.page.html',
  styleUrls: ['./settings.shared.scss', './widget.page.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WidgetPageComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly api = inject(ApiClient);
  private readonly toast = inject(ToastService);
  private readonly confirm = inject(ConfirmService);
  private readonly clipboard = inject(Clipboard);
  private readonly announcer = inject(LiveAnnouncer);
  private readonly origin = inject(DOCUMENT).defaultView?.location.origin ?? '';

  protected readonly formatDateTime = formatDateTime;
  protected readonly maxOrigins = WIDGET_MAX_ORIGINS;

  protected readonly settings = signal<WidgetSettings | null>(null);
  protected readonly loadError = signal<AppError | null>(null);
  protected readonly saving = signal<string | null>(null);
  protected readonly title = signal('');
  protected readonly greeting = signal('');
  protected readonly accent = signal('#0f766e');
  protected readonly position = signal<'right' | 'left'>('right');
  protected readonly locale = signal('en');
  protected readonly kbSuggestions = signal(true);
  protected readonly identityMode = signal<WidgetIdentityMode>('off');
  protected readonly originDraft = signal('');
  protected readonly originError = signal<string | null>(null);
  protected readonly secret = signal<string | null>(null);
  protected readonly copied = signal<string | null>(null);
  protected readonly appearanceError = signal<string | null>(null);

  protected readonly contrast = computed(() =>
    /^#[0-9a-f]{6}$/i.test(this.accent()) ? contrastOnAccent(this.accent()) : 0,
  );
  protected readonly snippet = computed(() => {
    const key = this.settings()?.publicKey;
    return key
      ? `<script src="${this.origin}/widget.js" data-workspace-key="${key}" async></script>`
      : '';
  });
  protected readonly identitySample = `// On your server, for the signed-in user (keep the secret server-side):
const expires = Math.floor(Date.now() / 1000) + 3600; // at most 24 h ahead
const signature = crypto
  .createHmac('sha256', process.env.RESOLVE_WIDGET_SECRET)
  .update(\`\${user.email}|\${expires}\`)
  .digest('hex');

// Then on the page (or call window.Resolve.identify({ email, name, signature, expires })):
// <script src=".../widget.js" data-workspace-key="..." data-user-email="{email}"
//   data-user-name="{name}" data-user-signature="{signature}" data-user-expires="{expires}" async></script>`;

  ngOnInit(): void {
    void this.load();
  }

  private ws(): string | null {
    return this.auth.activeWorkspace()?.id ?? null;
  }

  protected async load(): Promise<void> {
    const ws = this.ws();
    if (!ws) return;
    this.loadError.set(null);
    try {
      this.apply(
        await firstValueFrom(
          this.api.get(endpoint('getWidgetSettings', { workspaceId: ws }), widgetSettingsSchema),
        ),
      );
    } catch (err: unknown) {
      this.loadError.set(toAppError(err));
    }
  }

  /** Settings saved by a child section (AI answers). */
  protected applySaved(s: WidgetSettings): void {
    this.apply(s);
  }

  /**
   * Takes the server copy. Each form section resets only when its own server values changed,
   * so saving one section (AI answers, origins, the switch) keeps unsaved edits in another.
   */
  private apply(s: WidgetSettings): void {
    const prev = this.settings();
    this.settings.set(s);
    if (!prev || appearanceKey(prev) !== appearanceKey(s)) {
      this.title.set(s.title);
      this.greeting.set(s.greeting);
      this.accent.set(s.accentColor);
      this.position.set(s.position);
      this.locale.set(s.locale);
      this.kbSuggestions.set(s.kbSuggestions);
    }
    if (prev?.identity.mode !== s.identity.mode) this.identityMode.set(s.identity.mode);
  }

  private async patch(
    key: string,
    body: UpdateWidgetSettingsRequest,
    done: string,
  ): Promise<boolean> {
    const ws = this.ws();
    if (!ws) return false;
    this.saving.set(key);
    try {
      this.apply(
        await firstValueFrom(
          this.api.patch(
            endpoint('updateWidgetSettings', { workspaceId: ws }),
            body,
            widgetSettingsSchema,
          ),
        ),
      );
      this.toast.success(done);
      return true;
    } catch (err: unknown) {
      this.toast.error('Not saved', { description: toAppError(err).message });
      return false;
    } finally {
      this.saving.set(null);
    }
  }

  protected setEnabled(enabled: boolean): void {
    void this.patch('enabled', { enabled }, enabled ? 'Chat widget on' : 'Chat widget off');
  }

  protected addOrigin(event: Event): void {
    event.preventDefault();
    const s = this.settings();
    if (!s) return;
    const origin = normaliseOrigin(this.originDraft());
    if (!origin) {
      this.originError.set(
        'Use an origin such as https://www.example.com (https; http only for localhost; no path or wildcard).',
      );
      return;
    }
    if (s.allowedOrigins.includes(origin)) {
      this.originError.set('That origin is already allowed.');
      return;
    }
    if (s.allowedOrigins.length >= WIDGET_MAX_ORIGINS) {
      this.originError.set(`At most ${WIDGET_MAX_ORIGINS} origins.`);
      return;
    }
    this.originError.set(null);
    this.originDraft.set('');
    void this.patch(
      'origins',
      { allowedOrigins: [...s.allowedOrigins, origin] },
      `${origin} allowed`,
    );
  }

  protected removeOrigin(origin: string): void {
    const s = this.settings();
    if (!s) return;
    void this.patch(
      'origins',
      { allowedOrigins: s.allowedOrigins.filter((o) => o !== origin) },
      `${origin} removed`,
    );
  }

  protected saveAppearance(event: Event): void {
    event.preventDefault();
    const title = this.title().trim();
    if (!title || title.length > 60) {
      this.appearanceError.set('The title needs 1 to 60 characters.');
      return;
    }
    if (this.greeting().trim().length > 280) {
      this.appearanceError.set('The greeting can have at most 280 characters.');
      return;
    }
    if (!/^#[0-9a-f]{6}$/i.test(this.accent())) {
      this.appearanceError.set('The colour must be #rrggbb.');
      return;
    }
    if (!/^[a-z]{2}(-[A-Z]{2})?$/.test(this.locale())) {
      this.appearanceError.set('The language must be a tag such as en or en-IN.');
      return;
    }
    this.appearanceError.set(null);
    void this.patch(
      'appearance',
      {
        title,
        greeting: this.greeting().trim(),
        accentColor: this.accent().toLowerCase(),
        position: this.position(),
        locale: this.locale(),
        kbSuggestions: this.kbSuggestions(),
      },
      'Appearance saved',
    );
  }

  protected copy(label: string, text: string): void {
    const ok = this.clipboard.copy(text);
    this.copied.set(ok ? label : null);
    if (!ok)
      this.toast.error('Copying did not work', {
        description: 'Select the text and copy it by hand.',
      });
  }

  protected async rotateKey(): Promise<void> {
    const ws = this.ws();
    if (!ws) return;
    const ok = await this.confirm.ask({
      title: 'Rotate the widget key?',
      message:
        'Every open chat ends and the old snippet stops working until you paste the new one on your site.',
      confirmLabel: 'Rotate key',
      tone: 'danger',
    });
    if (!ok) return;
    this.saving.set('key');
    try {
      this.apply(
        await firstValueFrom(
          this.api.post(endpoint('rotateWidgetKey', { workspaceId: ws }), {}, widgetSettingsSchema),
        ),
      );
      this.toast.success('New key issued', { description: 'Update the snippet on your site.' });
    } catch (err: unknown) {
      this.toast.error('Key not rotated', { description: toAppError(err).message });
    } finally {
      this.saving.set(null);
    }
  }

  protected saveIdentityMode(): void {
    void this.patch('identity', { identityMode: this.identityMode() }, 'Identity setting saved');
  }

  protected async rotateSecret(): Promise<void> {
    const ws = this.ws();
    const s = this.settings();
    if (!ws || !s) return;
    if (s.identity.secretSet) {
      const ok = await this.confirm.ask({
        title: 'Issue a new identity secret?',
        message: 'Signatures made with the current secret stop working at once.',
        confirmLabel: 'Issue new secret',
        tone: 'danger',
      });
      if (!ok) return;
    }
    this.saving.set('secret');
    try {
      const res = await firstValueFrom(
        this.api.post(
          endpoint('rotateWidgetIdentitySecret', { workspaceId: ws }),
          {},
          widgetIdentitySecretResponseSchema,
        ),
      );
      this.apply(res.settings);
      this.secret.set(res.secret);
      this.copied.set(null);
      void this.announcer.announce(
        'Identity secret created. Copy it now; it is shown only once.',
        'assertive',
      );
    } catch (err: unknown) {
      this.toast.error('No secret issued', { description: toAppError(err).message });
    } finally {
      this.saving.set(null);
    }
  }

  protected async removeSecret(): Promise<void> {
    const ws = this.ws();
    if (!ws) return;
    const ok = await this.confirm.ask({
      title: 'Remove identity verification?',
      message:
        'Visitors can no longer be verified; if verification is required, the widget stops working.',
      confirmLabel: 'Remove',
      tone: 'danger',
    });
    if (!ok) return;
    try {
      this.apply(
        await firstValueFrom(
          this.api.delete(
            endpoint('deleteWidgetIdentitySecret', { workspaceId: ws }),
            widgetSettingsSchema,
          ),
        ),
      );
      this.secret.set(null);
      this.toast.success('Identity secret removed');
    } catch (err: unknown) {
      this.toast.error('Not removed', { description: toAppError(err).message });
    }
  }
}
