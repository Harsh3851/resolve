import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { AiSettings, WidgetSettings } from '@resolve/shared';
import { type Observable, Subject, of, throwError } from 'rxjs';
import { ApiClient } from '../../core/api/api-client';
import { AuthService } from '../../core/identity/auth.service';
import type { ConfirmOptions } from '../../ui/dialog/confirm-dialog.component';
import { ConfirmService } from '../../ui/dialog/confirm.service';
import { ToastService } from '../../ui/toast/toast.service';
import { AiApi } from '../ai/data/ai-api';
import { MembersDirectory } from '../tickets/data/members-directory';
import { type AiAnswersSource, aiAnswersStatus, aiAnswersStopWarning } from './ai-answers-status';
import { AiSettingsPageComponent } from './ai-settings.page';

/* Settings > AI: the read-only "AI answers in chat" line and the stop warning (design 6.2). */

function widget(
  enabled: boolean,
  blockedBy: WidgetSettings['aiAnswersAvailability']['blockedBy'] = [],
): NonNullable<AiAnswersSource> {
  return {
    aiAnswers: { enabled } as WidgetSettings['aiAnswers'],
    aiAnswersAvailability: { available: blockedBy.length === 0, blockedBy },
  };
}

function aiSettings(over: Partial<AiSettings> = {}): AiSettings {
  return {
    enabled: true,
    operatorAllowed: true,
    consent: null,
    currentConsentVersion: '1',
    providers: ['groq'],
    geminiOptIn: false,
    workersAiOptIn: false,
    providerConsents: [],
    autoTriage: true,
    draftsEnabled: true,
    toolsEnabled: false,
    piiRedaction: true,
    logRetentionDays: 30,
    categories: ['billing', 'other'],
    priorityRubric: null,
    linkDomains: [],
    workspaceDomains: [],
    usage: {
      day: '2026-12-02',
      used: 0,
      dailyQuota: 100,
      tokensIn: 0,
      tokensOut: 0,
      widgetUsed: 0,
      widgetDailyQuota: 50,
    },
    configuredProviders: ['groq'],
    updatedAt: null,
    ...over,
  };
}

describe('AI answers status', () => {
  it('reads On, Off, stopped (with the reasons) and unknown', () => {
    expect(aiAnswersStatus(widget(true))).toEqual({ state: 'on', value: 'On', note: null });
    expect(aiAnswersStatus(widget(false, ['ai_disabled']))).toEqual({
      state: 'off',
      value: 'Off',
      note: null,
    });
    const stopped = aiAnswersStatus(widget(true, ['ai_disabled', 'pii_redaction_off']));
    expect(stopped.state).toBe('stopped');
    expect(stopped.value).toBe('Off');
    expect(stopped.note).toBe(
      'Turned on in Chat widget, but stopped. AI is off for this workspace. Personal data masking must stay on for AI answers.',
    );
    expect(aiAnswersStatus(null)).toEqual({
      state: 'unknown',
      value: 'Unknown',
      note: 'Could not load the chat widget settings.',
    });
  });

  it('warns only when AI answers run (or might)', () => {
    expect(aiAnswersStopWarning(aiAnswersStatus(widget(true)))).toContain(
      'AI answers in the chat widget stop too',
    );
    expect(aiAnswersStopWarning(aiAnswersStatus(null))).toContain('If AI answers are on');
    expect(aiAnswersStopWarning(aiAnswersStatus(widget(false)))).toBe('');
    expect(aiAnswersStopWarning(aiAnswersStatus(widget(true, ['widget_disabled'])))).toBe('');
    expect(aiAnswersStopWarning(null)).toBe('');
  });
});

describe('Settings > AI answers line', () => {
  let asked: ConfirmOptions[];
  let widgetGets: number;

  function setup(
    widgetResponse: () => Observable<unknown>,
    canWidget = true,
  ): { el: HTMLElement; flush: () => Promise<void> } {
    asked = [];
    widgetGets = 0;
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        {
          provide: AuthService,
          useValue: {
            activeWorkspace: () => ({ id: '01JDQZ0000000000000000000W' }),
            role: () => 'owner',
            can: (p: string) => p !== 'tools.configure' && (canWidget || p !== 'channels.manage'),
          },
        },
        {
          provide: AiApi,
          useValue: {
            settings: () => of(aiSettings()),
            updateSettings: (_ws: string, body: Partial<AiSettings>) => of(aiSettings(body)),
          },
        },
        {
          provide: ApiClient,
          useValue: {
            get: () => {
              widgetGets += 1;
              return widgetResponse();
            },
          },
        },
        {
          provide: ConfirmService,
          useValue: {
            ask: (o: ConfirmOptions) => {
              asked.push(o);
              return Promise.resolve(false);
            },
          },
        },
        { provide: ToastService, useValue: { success: () => undefined, error: () => undefined } },
        {
          provide: MembersDirectory,
          useValue: { load: () => Promise.resolve(), members: () => [], find: () => null },
        },
      ],
    });
    const fixture = TestBed.createComponent(AiSettingsPageComponent);
    fixture.detectChanges();
    return {
      el: fixture.nativeElement as HTMLElement,
      flush: async () => {
        await fixture.whenStable();
        fixture.detectChanges();
      },
    };
  }

  const line = (el: HTMLElement) => el.querySelector('[data-testid="ai-answers-status"]');

  it('shows the read-only state with a link to the Chat widget settings', async () => {
    const { el, flush } = setup(() => of(widget(true)));
    await flush();
    const status = line(el);
    expect(status?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'AI answers in chat: On (configure in Chat widget)',
    );
    expect(status?.getAttribute('aria-live')).toBe('polite');
    expect(status?.querySelector('input, button, [role="switch"]')).toBeNull();
    const link = el.querySelector<HTMLAnchorElement>('[data-testid="ai-answers-configure"]');
    expect(link?.getAttribute('href')).toBe('/settings/widget#w-ai');
  });

  it('explains a stopped state and survives an unreadable widget', async () => {
    const stopped = setup(() => of(widget(true, ['pii_redaction_off'])));
    await stopped.flush();
    expect(line(stopped.el)?.querySelector('strong')?.textContent).toBe('Off');
    expect(stopped.el.querySelector('[data-testid="ai-answers-note"]')?.textContent).toContain(
      'Personal data masking must stay on',
    );
    TestBed.resetTestingModule();

    const failed = setup(() => throwError(() => new Error('boom')));
    await failed.flush();
    expect(failed.el.querySelector('[data-testid="ai-status"]')).not.toBeNull();
    expect(line(failed.el)?.querySelector('strong')?.textContent).toBe('Unknown');
  });

  it('hides the line from members who cannot see the widget', async () => {
    const { el, flush } = setup(() => of(widget(true)), false);
    await flush();
    expect(line(el)).toBeNull();
    expect(widgetGets).toBe(0);
  });

  it('warns that AI answers stop before AI or masking is turned off', async () => {
    const { el, flush } = setup(() => of(widget(true)));
    await flush();
    const off = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Turn AI off',
    );
    off?.click();
    await flush();
    const mask = el.querySelector<HTMLInputElement>('[data-testid="ai-redaction"]');
    if (!mask) throw new Error('no masking switch');
    mask.checked = false;
    mask.dispatchEvent(new Event('change'));
    await flush();
    expect(asked.map((o) => o.title)).toEqual([
      'Turn AI off?',
      'Send personal data to AI providers?',
    ]);
    for (const o of asked) {
      expect(o.message).toContain('AI answers in the chat widget stop too');
      expect(o.message).toContain('the next visitor message in a chat the AI is answering');
    }
    // Cancelled: the switch is put back.
    expect(mask.checked).toBeTrue();
  });

  it('refreshes the line after a change AI answers depend on', async () => {
    const { el, flush } = setup(() => of(widget(true)));
    await flush();
    expect(widgetGets).toBe(1);
    el.querySelector<HTMLInputElement>('[data-testid="ai-redaction"]')?.dispatchEvent(
      new Event('change'),
    );
    await flush();
    expect(widgetGets).toBe(2);
  });

  it('shows the latest load when overlapping loads resolve out of order', async () => {
    const older = new Subject<unknown>();
    const newer = new Subject<unknown>();
    const responses = [of(widget(true)), older, newer];
    const { el, flush } = setup(() => responses.shift() ?? of(widget(true)));
    await flush();
    const mask = el.querySelector<HTMLInputElement>('[data-testid="ai-redaction"]');
    if (!mask) throw new Error('no masking switch');
    // Two saves in a row: each reloads the widget settings.
    mask.dispatchEvent(new Event('change'));
    await flush();
    mask.dispatchEvent(new Event('change'));
    await flush();
    expect(widgetGets).toBe(3);
    newer.next(widget(true, ['pii_redaction_off']));
    newer.complete();
    await flush();
    older.next(widget(true));
    older.complete();
    await flush();
    expect(line(el)?.querySelector('strong')?.textContent).toBe('Off');
    expect(el.querySelector('[data-testid="ai-answers-note"]')?.textContent).toContain(
      'Personal data masking must stay on',
    );
  });

  it('offers Retry when the widget settings could not be loaded', async () => {
    let fail = true;
    const { el, flush } = setup(() =>
      fail ? throwError(() => new Error('down')) : of(widget(true)),
    );
    await flush();
    expect(line(el)?.querySelector('strong')?.textContent).toBe('Unknown');
    const retry = el.querySelector<HTMLButtonElement>('[data-testid="ai-answers-retry"]');
    expect(retry?.textContent?.trim()).toBe('Retry');
    expect(retry?.getAttribute('aria-describedby')).toBe('ai-answers-status');
    expect(line(el)?.getAttribute('aria-atomic')).toBe('true');
    fail = false;
    retry?.click();
    await flush();
    expect(widgetGets).toBe(2);
    expect(line(el)?.querySelector('strong')?.textContent).toBe('On');
    expect(el.querySelector('[data-testid="ai-answers-retry"]')).toBeNull();
  });
});
