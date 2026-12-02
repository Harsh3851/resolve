import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import {
  AI_ANSWERS_CONFIRMATION_VERSION,
  DEFAULT_SENSITIVE_TOPICS,
  type WidgetSettings,
} from '@resolve/shared';
import { of } from 'rxjs';
import { ApiClient } from '../../core/api/api-client';
import { AuthService } from '../../core/identity/auth.service';
import { ConfirmService } from '../../ui/dialog/confirm.service';
import { WidgetAiAnswersComponent } from './widget-ai-answers.component';
import { WidgetPageComponent, appearanceKey } from './widget.page';

/*
 * Saving one section of Settings > Chat widget must not drop unsaved edits in the other:
 * the AI answers form resets only when the server's AI values change, and the page's
 * appearance form only when the server's appearance changes.
 */

function makeSettings(over: Partial<WidgetSettings> = {}): WidgetSettings {
  return {
    enabled: true,
    publicKey: 'rs_pk_test',
    allowedOrigins: ['https://shop.example'],
    title: 'Acme help',
    greeting: 'Hi!',
    accentColor: '#0f766e',
    position: 'right',
    locale: 'en',
    kbSuggestions: true,
    identity: { mode: 'off', secretSet: false, secretRotatedAt: null },
    aiAnswers: {
      enabled: false,
      audience: 'everyone',
      maxTurns: 3,
      assistantName: 'Asha',
      sourcesMode: 'published',
      handoverMessage: null,
      offlineMessage: null,
      sensitiveTopics: DEFAULT_SENSITIVE_TOPICS.map((t) => ({ ...t, keywords: [...t.keywords] })),
      hours: { mode: 'always', timezone: 'Asia/Kolkata', windows: [] },
      enabledBy: null,
      enabledAt: null,
      confirmationVersion: null,
      currentConfirmationVersion: AI_ANSWERS_CONFIRMATION_VERSION,
    },
    aiAnswersAvailability: { available: true, blockedBy: [] },
    updatedAt: null,
    ...over,
  };
}

const authStub = {
  activeWorkspace: () => ({ id: '01JDQZ0000000000000000000W' }),
  role: () => 'owner',
  can: () => true,
};

function type(el: HTMLInputElement, value: string): void {
  el.value = value;
  el.dispatchEvent(new Event('input'));
}

describe('Settings > Chat widget sections', () => {
  it('keys the appearance on its own values only', () => {
    const s = makeSettings();
    expect(appearanceKey({ ...s, aiAnswers: { ...s.aiAnswers, maxTurns: 5 } })).toBe(
      appearanceKey(s),
    );
    expect(appearanceKey({ ...s, title: 'Other' })).not.toBe(appearanceKey(s));
  });

  it('AI answers keeps unsaved edits when another section saves, resets on its own change', () => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: AuthService, useValue: authStub },
        { provide: ApiClient, useValue: {} },
      ],
    });
    const fixture = TestBed.createComponent(WidgetAiAnswersComponent);
    const s1 = makeSettings();
    fixture.componentRef.setInput('settings', s1);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const name = () => el.querySelector<HTMLInputElement>('[data-testid="ai-assistant-name"]');
    const nameInput = name();
    if (!nameInput) throw new Error('no assistant name field');
    type(nameInput, 'Meera');
    fixture.detectChanges();

    // The page saved appearance (or the switch): new objects, same AI values.
    fixture.componentRef.setInput(
      'settings',
      makeSettings({ title: 'New title', aiAnswers: { ...s1.aiAnswers, enabled: true } }),
    );
    fixture.detectChanges();
    expect(name()?.value).toBe('Meera');

    // The server's AI values changed (this form saved, or another admin): the form follows.
    fixture.componentRef.setInput(
      'settings',
      makeSettings({ aiAnswers: { ...s1.aiAnswers, assistantName: 'Ravi' } }),
    );
    fixture.detectChanges();
    expect(name()?.value).toBe('Ravi');
  });

  it('the page keeps an unsaved title when AI answers saves, takes a changed server title', async () => {
    const s1 = makeSettings();
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: AuthService, useValue: authStub },
        { provide: ApiClient, useValue: { get: () => of(s1) } },
      ],
    });
    const fixture = TestBed.createComponent(WidgetPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const title = () => el.querySelector<HTMLInputElement>('[data-testid="widget-title"]');
    const titleInput = title();
    if (!titleInput) throw new Error('no title field');
    type(titleInput, 'Support (draft)');
    fixture.detectChanges();

    const section = fixture.debugElement.query(By.directive(WidgetAiAnswersComponent))
      .componentInstance as WidgetAiAnswersComponent;
    section.saved.emit(makeSettings({ aiAnswers: { ...s1.aiAnswers, maxTurns: 2 } }));
    fixture.detectChanges();
    expect(title()?.value).toBe('Support (draft)');

    section.saved.emit(makeSettings({ title: 'Renamed elsewhere' }));
    fixture.detectChanges();
    expect(title()?.value).toBe('Renamed elsewhere');
  });

  describe('turning AI answers on', () => {
    function setupToggle(serverVersion: string) {
      const bodies: unknown[] = [];
      const asked: unknown[] = [];
      const s = makeSettings();
      const settings = makeSettings({
        aiAnswers: { ...s.aiAnswers, currentConfirmationVersion: serverVersion },
      });
      TestBed.configureTestingModule({
        providers: [
          provideRouter([]),
          { provide: AuthService, useValue: authStub },
          {
            provide: ApiClient,
            useValue: {
              patch: (_url: string, body: unknown) => {
                bodies.push(body);
                return of(settings);
              },
            },
          },
          {
            provide: ConfirmService,
            useValue: {
              ask: (options: unknown) => {
                asked.push(options);
                return Promise.resolve(true);
              },
            },
          },
        ],
      });
      const fixture = TestBed.createComponent(WidgetAiAnswersComponent);
      fixture.componentRef.setInput('settings', settings);
      fixture.detectChanges();
      const toggle = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
        '[data-testid="ai-answers-toggle"]',
      );
      return { toggle, bodies, asked };
    }

    async function settle(done: () => boolean): Promise<void> {
      for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
    }

    it('sends the version of the confirmation text the page shows', async () => {
      const { toggle, bodies, asked } = setupToggle(AI_ANSWERS_CONFIRMATION_VERSION);
      toggle?.click();
      await settle(() => bodies.length > 0);
      expect(asked.length).toBe(1);
      expect(bodies).toEqual([
        { aiAnswers: { enabled: true, confirmationVersion: AI_ANSWERS_CONFIRMATION_VERSION } },
      ]);
    });

    it('does not confirm an outdated text when the server expects a newer one', async () => {
      const { toggle, bodies, asked } = setupToggle('2099-01-01');
      toggle?.click();
      await new Promise((r) => setTimeout(r, 50));
      expect(asked).toEqual([]);
      expect(bodies).toEqual([]);
    });
  });
});
