import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import {
  AI_ANSWERS_CONFIRMATION_VERSION,
  AI_ANSWERS_DEFAULT_ASSISTANT_NAME,
  AI_ANSWERS_DEFAULT_TIMEZONE,
  AI_ANSWERS_MAX_TOPICS,
  AI_ANSWERS_MAX_TURNS_MAX,
  AI_ANSWERS_MAX_TURNS_MIN,
  DEFAULT_SENSITIVE_TOPICS,
  type SensitiveTopic,
  type UpdateWidgetAiAnswers,
  type WidgetAiHours,
  type WidgetSettings,
  widgetSettingsSchema,
} from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { ApiClient } from '../../core/api/api-client';
import { toAppError } from '../../core/api/app-error';
import { formatDateTime } from '../../core/format/date';
import { AuthService } from '../../core/identity/auth.service';
import { endpoint } from '../../core/identity/endpoints';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { ConfirmService } from '../../ui/dialog/confirm.service';
import { IconComponent } from '../../ui/icon/icon.component';
import { ToastService } from '../../ui/toast/toast.service';
import {
  DAY_LABELS,
  DEFAULT_HANDOVER_MESSAGE,
  DEFAULT_OFFLINE_MESSAGE,
  aiFormKey,
  blockerCopies,
  canAddTopic,
  hoursProblem,
  normaliseKeyword,
  topicIdFor,
} from './widget-ai-answers';

type PreviewState = 'answer' | 'handover' | 'offline';

/** Shown when the server expects a newer confirmation text than the one built into this page. */
const CONFIRMATION_OUTDATED =
  'The confirmation text for AI answers was updated after this page loaded. Reload the page to read the new text, then turn AI answers on.';

/**
 * Settings > Chat widget > AI answers (ADR-0019): turn the assistant on (with a recorded
 * confirmation), who it answers, how many replies, sources, sensitive topics, wording, team
 * hours, an availability banner that links to the fix, and a static preview of the states.
 */
@Component({
  selector: 'rs-widget-ai-answers',
  imports: [BadgeComponent, ButtonDirective, CalloutComponent, IconComponent, RouterLink],
  templateUrl: './widget-ai-answers.component.html',
  styleUrls: ['./settings.shared.scss', './widget-ai-answers.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WidgetAiAnswersComponent {
  readonly settings = input.required<WidgetSettings>();
  /** Unsaved appearance values from the page, so the preview matches it. */
  readonly accent = input('#0f766e');
  readonly title = input('Support');
  /** The new settings after a save (the page applies them). */
  readonly saved = output<WidgetSettings>();

  private readonly auth = inject(AuthService);
  private readonly api = inject(ApiClient);
  private readonly toast = inject(ToastService);
  private readonly confirm = inject(ConfirmService);

  protected readonly formatDateTime = formatDateTime;
  protected readonly dayLabels = DAY_LABELS;
  protected readonly maxTopics = AI_ANSWERS_MAX_TOPICS;
  protected readonly turnOptions = Array.from(
    { length: AI_ANSWERS_MAX_TURNS_MAX - AI_ANSWERS_MAX_TURNS_MIN + 1 },
    (_, i) => AI_ANSWERS_MAX_TURNS_MIN + i,
  );
  protected readonly defaultHandover = DEFAULT_HANDOVER_MESSAGE;
  protected readonly defaultOffline = DEFAULT_OFFLINE_MESSAGE;
  protected readonly defaultName = AI_ANSWERS_DEFAULT_ASSISTANT_NAME;

  protected readonly saving = signal<'toggle' | 'form' | null>(null);
  protected readonly formError = signal<string | null>(null);
  protected readonly preview = signal<PreviewState>('answer');

  // Form state (saved together with "Save AI answers").
  protected readonly audience = signal<'everyone' | 'verified'>('everyone');
  protected readonly maxTurns = signal(3);
  protected readonly assistantName = signal('');
  protected readonly sourcesMode = signal<'published' | 'verified_only'>('published');
  protected readonly handoverMessage = signal('');
  protected readonly offlineMessage = signal('');
  protected readonly topics = signal<readonly SensitiveTopic[]>([]);
  protected readonly hours = signal<WidgetAiHours>({
    mode: 'always',
    timezone: AI_ANSWERS_DEFAULT_TIMEZONE,
    windows: [],
  });
  protected readonly newTopic = signal('');
  protected readonly keywordDrafts = signal<Readonly<Record<string, string>>>({});
  protected readonly topicError = signal<string | null>(null);

  protected readonly ai = computed(() => this.settings().aiAnswers);
  /** Changes only when the server's form values change (not on unrelated saves). */
  private readonly formKey = computed(() => aiFormKey(this.ai()));
  protected readonly availability = computed(() => this.settings().aiAnswersAvailability);
  protected readonly blockers = computed(() => blockerCopies(this.availability().blockedBy));
  protected readonly canConfigure = computed(() => {
    this.auth.role();
    return this.auth.can('ai.configure');
  });
  /** Turning on needs availability; turning off is always allowed (with the permission). */
  protected readonly toggleDisabled = computed(
    () => !this.canConfigure() || (!this.ai().enabled && !this.availability().available),
  );
  protected readonly identityOff = computed(() => this.settings().identity.mode === 'off');
  protected readonly previewName = computed(
    () => this.assistantName().trim() || AI_ANSWERS_DEFAULT_ASSISTANT_NAME,
  );
  protected readonly topicsFull = computed(() => !canAddTopic(this.topics()));
  protected readonly defaultTopicIds = DEFAULT_SENSITIVE_TOPICS.map((t) => t.id);

  constructor() {
    // Reset the form when the server's AI answers values change (load, this form's save). A save
    // elsewhere on the page or the on/off switch leaves unsaved edits here alone.
    effect(() => {
      this.formKey();
      untracked(() => {
        const ai = this.ai();
        this.audience.set(ai.audience);
        this.maxTurns.set(ai.maxTurns);
        this.assistantName.set(ai.assistantName);
        this.sourcesMode.set(ai.sourcesMode);
        this.handoverMessage.set(ai.handoverMessage ?? '');
        this.offlineMessage.set(ai.offlineMessage ?? '');
        this.topics.set(ai.sensitiveTopics.map((t) => ({ ...t, keywords: [...t.keywords] })));
        this.hours.set({ ...ai.hours, windows: ai.hours.windows.map((w) => ({ ...w })) });
        this.keywordDrafts.set({});
        this.topicError.set(null);
        this.formError.set(null);
      });
    });
  }

  /** Saves; returns the error reason when the server refused (after showing it). */
  private async patch(
    body: UpdateWidgetAiAnswers,
    key: 'toggle' | 'form',
    done: string,
  ): Promise<string | null> {
    const ws = this.auth.activeWorkspace()?.id;
    if (!ws) return null;
    this.saving.set(key);
    try {
      const next = await firstValueFrom(
        this.api.patch(
          endpoint('updateWidgetSettings', { workspaceId: ws }),
          { aiAnswers: body },
          widgetSettingsSchema,
        ),
      );
      this.saved.emit(next);
      this.toast.success(done);
      return null;
    } catch (err: unknown) {
      const error = toAppError(err);
      // Availability or the confirmation text changed under us: reload both.
      if (
        error.reason === 'AI_ANSWERS_UNAVAILABLE' ||
        error.reason === 'AI_ANSWERS_CONFIRMATION_REQUIRED'
      )
        await this.reload(ws);
      // setEnabled asks again (or explains) when the confirmation is required.
      if (error.reason === 'AI_ANSWERS_CONFIRMATION_REQUIRED') return error.reason;
      const message =
        error.status === 403
          ? 'Changing AI answers needs the AI settings permission (owners and admins).'
          : error.reason === 'AI_ANSWERS_UNAVAILABLE'
            ? 'AI answers cannot be turned on right now. The banner above says why.'
            : error.message;
      if (key === 'form') this.formError.set(message);
      this.toast.error('Not saved', { description: message });
      return error.reason ?? 'ERROR';
    } finally {
      this.saving.set(null);
    }
  }

  private async reload(ws: string): Promise<void> {
    try {
      this.saved.emit(
        await firstValueFrom(
          this.api.get(endpoint('getWidgetSettings', { workspaceId: ws }), widgetSettingsSchema),
        ),
      );
    } catch {
      // Keep what is on screen.
    }
  }

  protected async setEnabled(enabled: boolean, retry = false): Promise<void> {
    if (!enabled) {
      await this.patch({ enabled: false }, 'toggle', 'AI answers off');
      return;
    }
    // The version sent is the one of the text shown below (built into this page), never one
    // echoed from the server: a newer server text needs a page reload first.
    if (this.ai().currentConfirmationVersion !== AI_ANSWERS_CONFIRMATION_VERSION) {
      this.toast.error('Not turned on', { description: CONFIRMATION_OUTDATED });
      return;
    }
    const ok = await this.confirm.ask({
      title: 'Let the AI assistant answer first?',
      message:
        'Replies from the AI assistant are sent to visitors without a person reviewing them, and are always labelled as AI. Visitor messages go to your AI provider with personal data masked. The assistant answers only from your published, public help articles; anything else goes to your team with the full conversation.',
      confirmLabel: 'Turn on AI answers',
      cancelLabel: 'Not now',
    });
    if (!ok) return;
    const refused = await this.patch(
      { enabled: true, confirmationVersion: AI_ANSWERS_CONFIRMATION_VERSION },
      'toggle',
      'AI answers on',
    );
    if (refused !== 'AI_ANSWERS_CONFIRMATION_REQUIRED') return;
    // Reloaded meanwhile: ask again with the current text once, or explain why we cannot.
    if (!retry && this.ai().currentConfirmationVersion === AI_ANSWERS_CONFIRMATION_VERSION) {
      await this.setEnabled(true, true);
      return;
    }
    this.toast.error('Not turned on', { description: CONFIRMATION_OUTDATED });
  }

  // ---------------------------------------------------------------- topics

  protected toggleTopic(id: string, enabled: boolean): void {
    this.topics.update((list) => list.map((t) => (t.id === id ? { ...t, enabled } : t)));
  }

  protected setKeywordDraft(id: string, value: string): void {
    this.keywordDrafts.update((d) => ({ ...d, [id]: value }));
  }

  protected addKeyword(event: Event, id: string): void {
    event.preventDefault();
    const raw = this.keywordDrafts()[id] ?? '';
    const keyword = normaliseKeyword(raw);
    if (!keyword) {
      this.topicError.set('Keywords need 2 to 60 characters.');
      return;
    }
    const topic = this.topics().find((t) => t.id === id);
    if (topic && topic.keywords.length >= 40) {
      this.topicError.set('A topic can have at most 40 keywords.');
      return;
    }
    this.topicError.set(null);
    this.topics.update((list) =>
      list.map((t) =>
        t.id === id && !t.keywords.includes(keyword)
          ? { ...t, keywords: [...t.keywords, keyword] }
          : t,
      ),
    );
    this.setKeywordDraft(id, '');
  }

  protected removeKeyword(id: string, keyword: string): void {
    this.topics.update((list) =>
      list.map((t) =>
        t.id === id ? { ...t, keywords: t.keywords.filter((k) => k !== keyword) } : t,
      ),
    );
  }

  protected addTopic(event: Event): void {
    event.preventDefault();
    const label = this.newTopic().trim();
    if (label.length < 1 || label.length > 40) {
      this.topicError.set('A topic name needs 1 to 40 characters.');
      return;
    }
    if (this.topicsFull()) {
      this.topicError.set(`At most ${AI_ANSWERS_MAX_TOPICS} topics.`);
      return;
    }
    const id = topicIdFor(
      label,
      this.topics().map((t) => t.id),
    );
    this.topicError.set(null);
    this.topics.update((list) => [...list, { id, label, keywords: [], enabled: true }]);
    this.newTopic.set('');
  }

  /** Workspace topics can be removed; the shipped defaults can only be switched off. */
  protected removeTopic(id: string): void {
    this.topics.update((list) => list.filter((t) => t.id !== id));
  }

  // ---------------------------------------------------------------- hours

  protected setHoursMode(mode: 'always' | 'schedule'): void {
    this.hours.update((h) => ({
      ...h,
      mode,
      windows:
        mode === 'schedule' && h.windows.length === 0
          ? [1, 2, 3, 4, 5].map((day) => ({ day, start: '10:00', end: '19:00' }))
          : h.windows,
    }));
  }

  protected setTimezone(timezone: string): void {
    this.hours.update((h) => ({ ...h, timezone: timezone.trim() }));
  }

  protected setWindow(index: number, field: 'day' | 'start' | 'end', value: string): void {
    this.hours.update((h) => ({
      ...h,
      windows: h.windows.map((w, i) =>
        i === index ? { ...w, [field]: field === 'day' ? Number(value) : value } : w,
      ),
    }));
  }

  protected addWindow(): void {
    this.hours.update((h) =>
      h.windows.length >= 14
        ? h
        : { ...h, windows: [...h.windows, { day: 6, start: '10:00', end: '14:00' }] },
    );
  }

  protected removeWindow(index: number): void {
    this.hours.update((h) => ({ ...h, windows: h.windows.filter((_, i) => i !== index) }));
  }

  // ---------------------------------------------------------------- save

  protected save(event: Event): void {
    event.preventDefault();
    const name = this.assistantName().trim();
    if (name.length < 1 || name.length > 40) {
      this.formError.set('The assistant name needs 1 to 40 characters.');
      return;
    }
    if (this.handoverMessage().trim().length > 280 || this.offlineMessage().trim().length > 280) {
      this.formError.set('Messages can have at most 280 characters.');
      return;
    }
    if (this.audience() === 'verified' && this.identityOff()) {
      this.formError.set(
        'Limiting AI answers to signed-in visitors needs identity verification turned on (below).',
      );
      return;
    }
    const problem = hoursProblem(this.hours());
    if (problem) {
      this.formError.set(problem);
      return;
    }
    this.formError.set(null);
    void this.patch(
      {
        audience: this.audience(),
        maxTurns: this.maxTurns(),
        assistantName: name,
        sourcesMode: this.sourcesMode(),
        handoverMessage: this.handoverMessage().trim() || null,
        offlineMessage: this.offlineMessage().trim() || null,
        sensitiveTopics: [...this.topics()],
        hours: this.hours(),
      },
      'form',
      'AI answers saved',
    );
  }
}
