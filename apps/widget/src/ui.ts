import {
  displayMessageText,
  type WidgetArticleSuggestion,
  type WidgetConversation,
  type WidgetMessage,
  type WidgetPublicConfig,
} from '@resolve/shared';
import {
  announcementFor,
  assistantName,
  canAskForPerson,
  endsAiWait,
  feedbackTarget,
  followUpState,
  humanForGood,
  isValidEmail,
  keepHuman,
  modeAfter,
  SLOW_ANSWER_MS,
  slowOfferDue,
  subtitleFor,
} from './ai.js';
import { ApiError, type Identity, type WidgetApi } from './api.js';
import { CLOSE_ICON, DOC_ICON, fileLabel, FileViews, IMAGE_ICON } from './attachments.js';
import { h, icon, renderMarkdown, renderText, textOn, uid } from './dom.js';
import { captionTooLong, fileErrorMessage } from './file-errors.js';
import { fill, strings, type Strings } from './i18n.js';
import type { SseFrame } from './sse.js';
import { WIDGET_CSS } from './styles.js';

/*
 * Launcher + panel inside a shadow root. Three views: home (greeting, first message, KB
 * suggestions), article, and the conversation. Live updates come from the visitor stream with
 * catch-up by message id; after repeated stream failures it polls while the panel is open.
 * AI-first chats (ADR-0019): AI answers carry a fixed chip and label with source buttons, the
 * latest one asks for feedback, "Talk to a person" stays one tap away while the AI answers, and
 * after a handover the chat is with the team for good (optional follow-up email for anonymous
 * visitors). Every AI or system wording comes from the server or from i18n, never from a model.
 */

const CHAT_ICON = 'M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2z';
/** Material "attach_file" (Apache-2.0). */
const ATTACH_ICON =
  'M16.5 6v11.5c0 2.21-1.79 4-4 4s-4-1.79-4-4V5c0-1.38 1.12-2.5 2.5-2.5s2.5 1.12 2.5 2.5v10.5c0 .55-.45 1-1 1s-1-.45-1-1V6H10v9.5c0 1.38 1.12 2.5 2.5 2.5s2.5-1.12 2.5-2.5V5c0-2.21-1.79-4-4-4S7 2.79 7 5v12.5c0 3.04 2.46 5.5 5.5 5.5s5.5-2.46 5.5-5.5V6h-1.5z';
/** What the API stores (ADR-0022); the server verifies the bytes, this only saves a round trip. */
const FILE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'];
/** Inclusive, as on the server: a file of exactly 2 MiB is accepted. */
const FILE_MAX_BYTES = 2 * 1024 * 1024;
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;
const POLL_MS = 5_000;
const STREAM_RETRY_WHILE_POLLING_MS = 60_000;
const TYPING_SIGNAL_MS = 3_000;
const TYPING_SHOWN_MS = 6_000;
const SUGGEST_DEBOUNCE_MS = 400;

export interface WidgetOptions {
  doc: Document;
  win: Window;
  api: WidgetApi;
  config: WidgetPublicConfig;
  /** Test-only (`data-test-open-shadow`): an open shadow root so Playwright can query it. */
  openShadow: boolean;
}

export class ChatWidget {
  private readonly doc: Document;
  private readonly t: Strings;
  private readonly host: HTMLElement;
  private readonly root: HTMLElement;
  private readonly launcher: HTMLButtonElement;
  private readonly badge: HTMLElement;
  private readonly panel: HTMLElement;
  private readonly homeView: HTMLElement;
  private readonly articleView: HTMLElement;
  private readonly chatView: HTMLElement;
  private readonly firstInput: HTMLTextAreaElement;
  private readonly firstSend: HTMLButtonElement;
  private readonly suggestionList: HTMLUListElement;
  private readonly articleBody: HTMLElement;
  private readonly log: HTMLElement;
  private readonly typingEl: HTMLElement;
  private readonly statusEl: HTMLElement;
  private readonly composer: HTMLTextAreaElement;
  private readonly composerSend: HTMLButtonElement;
  private readonly fileInput: HTMLInputElement;
  private readonly attachButton: HTMLButtonElement;
  /** The picked file waiting to be sent, shown above the composer with a remove button. */
  private readonly stagedEl: HTMLElement;
  private staged: { file: File; url: string | null } | null = null;
  private readonly files: FileViews;
  private readonly announcer: HTMLElement;
  private readonly subtitleEl: HTMLElement;
  private readonly talkBtn: HTMLButtonElement;
  private readonly slowEl: HTMLElement;
  private readonly slowBtn: HTMLButtonElement;
  private readonly followUpEl: HTMLElement;
  /** Errors of the AI actions ("Talk to a person"); kept apart from the connection status. */
  private readonly actionStatus: HTMLElement;
  private readonly articleBack: HTMLButtonElement;

  private isOpen = false;
  private loaded = false;
  private conversation: WidgetConversation | null = null;
  /** Id of the conversation that is with the team for good (sticky human mode), if any. */
  private humanFor: string | null = null;
  private readonly seen = new Set<string>();
  private lastId: string | null = null;
  private sending = false;
  private lastTypingSignal = 0;
  private typingTimer: ReturnType<typeof setTimeout> | undefined;
  private suggestTimer: ReturnType<typeof setTimeout> | undefined;
  private suggestSeq = 0;
  private live: AbortController | null = null;
  private failures = 0;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private catchUp: Promise<void> | null = null;
  private catchUpAgain = false;
  /** Every message shown, oldest first (feedback placement). */
  private readonly messages: WidgetMessage[] = [];
  private readonly messageEls = new Map<string, HTMLElement>();
  private feedbackRow: { id: string; el: HTMLElement } | null = null;
  private feedbackPending = false;
  private talkPending = false;
  private slowTimer: ReturnType<typeof setTimeout> | undefined;
  private followUpKey = '';
  private followUpEditing = false;
  private followUpPending = false;
  /** A follow-up message that must survive re-renders (e.g. "can no longer be changed"). */
  private followUpNotice = '';
  private readyFrames = 0;
  private articleReturn: { view: 'home' | 'chat'; opener: HTMLElement | null } = {
    view: 'home',
    opener: null,
  };

  constructor(private readonly opts: WidgetOptions) {
    const { doc, config } = opts;
    this.doc = doc;
    this.t = strings(config.locale);
    const t = this.t;

    this.host = doc.createElement('resolve-chat-widget');
    const shadow = this.host.attachShadow({ mode: opts.openShadow ? 'open' : 'closed' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(WIDGET_CSS);
    shadow.adoptedStyleSheets = [sheet];

    this.badge = h(doc, 'span', { className: 'badge', attrs: { 'aria-hidden': 'true' } });
    this.badge.hidden = true;
    this.launcher = h(
      doc,
      'button',
      {
        className: 'launcher',
        attrs: { type: 'button', 'aria-label': t.openChat, 'aria-expanded': 'false' },
        on: {
          click: () => {
            this.toggle();
          },
        },
      },
      icon(doc, CHAT_ICON),
      this.badge,
    );

    const titleId = uid('title');
    const firstId = uid('first');
    this.firstInput = h(doc, 'textarea', {
      attrs: { id: firstId, rows: '3', placeholder: t.helpPlaceholder, maxlength: '4000' },
      on: {
        input: () => {
          this.onFirstInput();
        },
        keydown: (e) => {
          this.onEnter(e, () => this.sendFirst());
        },
      },
    });
    this.firstSend = h(
      doc,
      'button',
      {
        className: 'primary',
        attrs: { type: 'button' },
        on: { click: () => void this.sendFirst() },
      },
      t.send,
    );
    this.suggestionList = h(doc, 'ul', {
      className: 'suggestions',
      attrs: { 'aria-label': t.suggestions },
    });
    this.suggestionList.hidden = true;
    this.homeView = h(
      doc,
      'div',
      { className: 'body' },
      config.greeting ? h(doc, 'p', { className: 'greeting' }, config.greeting) : null,
      config.ai.enabled
        ? h(
            doc,
            'p',
            { className: 'ai-notice', attrs: { 'data-testid': 'ai-notice' } },
            h(doc, 'span', { className: 'chip', attrs: { 'aria-hidden': 'true' } }, t.aiChip),
            fill(t.aiNotice, { name: assistantName(config, t) }),
          )
        : null,
      h(doc, 'label', { className: 'label', attrs: { for: firstId } }, t.helpLabel),
      this.firstInput,
      this.firstSend,
      this.suggestionList,
    );

    this.articleBody = h(doc, 'div', { className: 'article md' });
    this.articleBack = h(
      doc,
      'button',
      {
        className: 'link-btn',
        attrs: { type: 'button' },
        on: {
          click: () => {
            this.closeArticle();
          },
        },
      },
      t.back,
    );
    this.articleView = h(doc, 'div', { className: 'body' }, this.articleBack, this.articleBody);
    this.articleView.hidden = true;

    const composerId = uid('composer');
    this.log = h(doc, 'div', {
      className: 'log',
      attrs: { role: 'log', 'aria-live': 'polite', 'aria-label': config.title, tabindex: '0' },
    });
    this.typingEl = h(doc, 'div', { className: 'typing', attrs: { 'aria-live': 'polite' } });
    this.composer = h(doc, 'textarea', {
      attrs: { id: composerId, rows: '1', placeholder: t.messagePlaceholder, maxlength: '4000' },
      on: {
        input: () => {
          this.onComposerInput();
        },
        keydown: (e) => {
          this.onEnter(e, () => this.sendReply());
        },
      },
    });
    this.composerSend = h(
      doc,
      'button',
      {
        className: 'primary',
        attrs: { type: 'button' },
        on: { click: () => void this.sendReply() },
      },
      t.send,
    );
    this.fileInput = h(doc, 'input', {
      className: 'sr',
      attrs: { type: 'file', accept: FILE_TYPES.join(','), tabindex: '-1', 'aria-hidden': 'true' },
      on: {
        change: () => {
          this.stageFile();
        },
      },
    });
    this.attachButton = h(
      doc,
      'button',
      {
        className: 'icon-btn attach',
        attrs: { type: 'button', 'aria-label': t.attachFile, title: t.attachFile },
        on: {
          click: () => {
            this.fileInput.click();
          },
        },
      },
      icon(doc, ATTACH_ICON),
    );
    this.slowBtn = h(
      doc,
      'button',
      {
        className: 'secondary',
        attrs: { type: 'button' },
        on: { click: () => void this.askForPerson() },
      },
      t.talkToPerson,
    );
    this.slowEl = h(
      doc,
      'div',
      { className: 'notice', attrs: { 'data-testid': 'ai-slow' } },
      h(doc, 'span', {}, t.slowAnswer),
      this.slowBtn,
    );
    this.slowEl.hidden = true;
    this.followUpEl = h(doc, 'div', {
      className: 'follow-up',
      attrs: { 'data-testid': 'follow-up' },
    });
    this.followUpEl.hidden = true;
    this.actionStatus = h(doc, 'p', {
      className: 'err action-status',
      attrs: { role: 'status', 'data-testid': 'action-status' },
    });
    this.stagedEl = h(doc, 'div', {
      className: 'staged',
      attrs: { role: 'group', 'aria-label': t.fileToSend, 'data-testid': 'staged-file' },
    });
    this.stagedEl.hidden = true;
    this.chatView = h(
      doc,
      'div',
      { className: 'body chat' },
      this.log,
      this.slowEl,
      this.actionStatus,
      this.followUpEl,
      this.typingEl,
      this.stagedEl,
      h(
        doc,
        'div',
        { className: 'composer' },
        h(doc, 'label', { className: 'sr', attrs: { for: composerId } }, t.messageLabel),
        this.attachButton,
        this.fileInput,
        this.composer,
        this.composerSend,
      ),
    );
    this.chatView.hidden = true;

    this.statusEl = h(doc, 'div', { className: 'status', attrs: { role: 'status' } });
    this.announcer = h(doc, 'div', { className: 'sr', attrs: { 'aria-live': 'polite' } });
    const subtitleId = uid('subtitle');
    this.subtitleEl = h(doc, 'p', {
      className: 'subtitle',
      attrs: { id: subtitleId, 'data-testid': 'subtitle' },
    });
    this.talkBtn = h(
      doc,
      'button',
      {
        className: 'talk',
        attrs: { type: 'button', 'aria-describedby': subtitleId },
        on: { click: () => void this.askForPerson() },
      },
      t.talkToPerson,
    );
    this.talkBtn.hidden = true;
    const closeBtn = h(
      doc,
      'button',
      {
        className: 'icon-btn',
        attrs: { type: 'button', 'aria-label': t.closeChat },
        on: {
          click: () => {
            this.close();
          },
        },
      },
      icon(doc, CLOSE_ICON),
    );
    this.panel = h(
      doc,
      'div',
      {
        className: 'panel',
        attrs: { role: 'dialog', 'aria-labelledby': titleId, 'aria-modal': 'false' },
        on: {
          keydown: (e) => {
            this.onPanelKey(e as KeyboardEvent);
          },
        },
      },
      h(
        doc,
        'div',
        { className: 'header' },
        h(
          doc,
          'div',
          { className: 'head-text' },
          h(doc, 'h2', { className: 'title', attrs: { id: titleId } }, config.title),
          this.subtitleEl,
        ),
        this.talkBtn,
        closeBtn,
      ),
      this.statusEl,
      this.homeView,
      this.articleView,
      this.chatView,
    );
    this.panel.hidden = true;

    this.root = h(
      doc,
      'div',
      { className: config.position === 'left' ? 'root left' : 'root' },
      this.panel,
      this.launcher,
      this.announcer,
    );
    // Theme through CSSOM custom properties (allowed under a strict style-src).
    this.root.style.setProperty('--rs-accent', config.accentColor);
    this.root.style.setProperty('--rs-on-accent', textOn(config.accentColor));
    shadow.appendChild(this.root);
    this.files = new FileViews({
      doc,
      t,
      api: opts.api,
      layer: this.panel,
      notify: (text) => {
        this.setStatus(text);
      },
      previewShown: () => {
        this.keepLatestInView();
      },
    });

    opts.api.onSessionReset = () => {
      this.resetConversation();
    };
    this.refreshAi();
  }

  mount(): void {
    this.doc.body.appendChild(this.host);
  }

  // ---------------------------------------------------------------- open / close

  toggle(): void {
    if (this.isOpen) this.close();
    else this.open();
  }

  open(): void {
    if (this.isOpen) return;
    this.isOpen = true;
    this.panel.hidden = false;
    this.badge.hidden = true;
    this.launcher.setAttribute('aria-expanded', 'true');
    this.focusView();
    if (!this.loaded) void this.load();
    else if (this.conversation && this.failures >= 3) this.startPolling();
  }

  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    // The viewer is part of the panel: reopening shows the conversation, not a stale image.
    this.files.dismissViewer();
    this.panel.hidden = true;
    this.launcher.setAttribute('aria-expanded', 'false');
    this.stopPolling();
    this.launcher.focus();
  }

  /**
   * `Resolve.identify()`: a different identity never inherits the running conversation (shared
   * devices, review M1); the next message starts a session for the new identity.
   */
  identify(identity: Identity | undefined): void {
    if (this.opts.api.setIdentity(identity) || !this.conversation) this.restart();
  }

  /** `Resolve.reset()`: call it when the host page signs its user out. */
  reset(): void {
    this.opts.api.dropSession();
    this.restart();
  }

  private restart(): void {
    this.resetConversation();
    this.firstInput.value = '';
    this.composer.value = '';
    this.loaded = false;
    if (this.isOpen) void this.load();
  }

  private focusView(): void {
    const target = !this.chatView.hidden
      ? this.composer
      : !this.articleView.hidden
        ? this.articleView.querySelector('button')
        : this.firstInput;
    target?.focus();
  }

  private show(view: 'home' | 'article' | 'chat'): void {
    this.homeView.hidden = view !== 'home';
    this.articleView.hidden = view !== 'article';
    this.chatView.hidden = view !== 'chat';
    if (this.isOpen) this.focusView();
  }

  private onPanelKey(e: KeyboardEvent): void {
    // The image viewer is a dialog of its own: Escape closes it, Tab stays inside it.
    if (this.files.onKey(e)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      // In an article, Escape goes back to where it was opened from (and its button).
      if (!this.articleView.hidden) this.closeArticle();
      else this.close();
      return;
    }
    // Full-screen on small screens: keep Tab inside the panel (focus trap).
    if (e.key !== 'Tab' || !this.opts.win.matchMedia('(max-width: 479px)').matches) return;
    const focusables = [
      ...this.panel.querySelectorAll<HTMLElement>('button, textarea, a[href], [tabindex="0"]'),
    ].filter((el) => !el.closest('[hidden]'));
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const current = (this.panel.getRootNode() as ShadowRoot).activeElement;
    if (!first || !last) return;
    if (e.shiftKey && current === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && current === last) {
      e.preventDefault();
      first.focus();
    }
  }

  private onEnter(e: Event, action: () => Promise<void>): void {
    const k = e as KeyboardEvent;
    if (k.key === 'Enter' && !k.shiftKey && !k.isComposing) {
      e.preventDefault();
      void action();
    }
  }

  // ---------------------------------------------------------------- data

  private async load(): Promise<void> {
    this.loaded = true;
    this.setStatus(this.t.loading);
    try {
      const res = await this.opts.api.conversation();
      this.setStatus('');
      if (res.conversation) {
        this.setConversation(res.conversation);
        this.appendMessages(res.messages, false);
        this.refreshAi();
        this.show('chat');
        this.startLive();
      }
    } catch (err) {
      this.loaded = false;
      this.showError(err);
    }
  }

  private resetConversation(): void {
    this.stopLive();
    this.conversation = null;
    this.humanFor = null;
    this.seen.clear();
    this.lastId = null;
    this.messages.length = 0;
    this.messageEls.clear();
    this.feedbackRow = null;
    this.followUpEditing = false;
    this.followUpNotice = '';
    this.clearSlow();
    this.files.clear();
    this.clearStaged();
    this.log.replaceChildren();
    this.refreshAi();
    this.show('home');
  }

  private appendMessages(messages: readonly WidgetMessage[], announce: boolean): void {
    let added = false;
    for (const m of messages) {
      if (this.seen.has(m.id)) continue;
      this.seen.add(m.id);
      this.lastId = m.id;
      this.messages.push(m);
      added = true;
      const el = this.renderMessage(m);
      this.messageEls.set(m.id, el);
      this.log.appendChild(el);
      if (this.conversation) {
        const mode = modeAfter(this.conversation.mode, m);
        // A handover or takeover line, or a teammate's reply: with the team for good.
        if (modeAfter('ai', m) === 'human') this.humanFor = this.conversation.id;
        if (mode !== this.conversation.mode) {
          this.conversation = { ...this.conversation, mode };
          this.hideTyping();
          // The handover reason and follow-up email come with the conversation.
          void this.resync();
        }
      }
      if (m.author !== 'visitor') {
        if (m.author === 'agent' || m.author === 'ai') this.hideTyping();
        if (endsAiWait(m)) this.clearSlow();
        const text = announcementFor(m, this.t);
        if (announce && !this.isOpen && text) {
          this.badge.hidden = false;
          this.announcer.textContent = text;
        }
      }
    }
    if (added) this.refreshAi();
    this.log.scrollTop = this.log.scrollHeight;
  }

  /**
   * After content above the end grows (a thumbnail decoded), scroll to the end again, unless the
   * visitor had scrolled up to read older messages.
   */
  private keepLatestInView(): void {
    const log = this.log;
    if (log.scrollHeight - log.scrollTop - log.clientHeight < 240) log.scrollTop = log.scrollHeight;
  }

  private timeEl(m: WidgetMessage): HTMLElement {
    const when = new Date(m.createdAt);
    return h(
      this.doc,
      'time',
      { attrs: { datetime: m.createdAt } },
      Number.isNaN(when.getTime())
        ? ''
        : when.toLocaleTimeString(this.opts.config.locale, { hour: '2-digit', minute: '2-digit' }),
    );
  }

  private renderMessage(m: WidgetMessage): HTMLElement {
    const doc = this.doc;
    const t = this.t;
    if (m.author === 'system') {
      // Fixed copy written by code on the server; focusable so actions can move focus to it.
      const line = h(doc, 'p', {
        className: 'sys',
        attrs: { tabindex: '-1', 'data-kind': m.kind ?? 'notice', 'data-testid': 'system-line' },
      });
      renderText(doc, line, m.text);
      return line;
    }
    if (m.author === 'ai') {
      const body = h(doc, 'div', { className: 'md' });
      renderMarkdown(doc, body, m.text);
      const citations = (m.citations ?? []).slice(0, 3);
      return h(
        doc,
        'article',
        {
          className: 'msg ai',
          attrs: { 'aria-label': t.aiAnswerLabel, 'data-testid': 'ai-answer' },
        },
        h(
          doc,
          'div',
          { className: 'ai-head' },
          h(doc, 'span', { className: 'chip', attrs: { 'aria-hidden': 'true' } }, t.aiChip),
          h(doc, 'span', { attrs: { 'aria-hidden': 'true' } }, assistantName(this.opts.config, t)),
        ),
        h(doc, 'span', { className: 'sr' }, `${t.aiAssistant}: `),
        body,
        citations.length
          ? h(
              doc,
              'div',
              { className: 'sources' },
              h(doc, 'p', { className: 'sources-label' }, t.sources),
              h(
                doc,
                'ul',
                { attrs: { 'aria-label': t.sources } },
                ...citations.map((c) =>
                  h(
                    doc,
                    'li',
                    {},
                    h(
                      doc,
                      'button',
                      {
                        className: 'source',
                        attrs: { type: 'button' },
                        on: {
                          click: (e) => void this.openArticle(c.documentId, e.currentTarget),
                        },
                      },
                      c.title,
                    ),
                  ),
                ),
              ),
            )
          : null,
        this.timeEl(m),
      );
    }
    // A message may be only files (no empty bubble); the old automatic caption is left out.
    // An older API may send files without ids or types (or no list): see normaliseFile.
    const files = Array.isArray(m.attachments) ? m.attachments : [];
    const text = displayMessageText(m.text, files);
    let body: HTMLElement | null = null;
    if (text) {
      body = h(doc, 'div', { className: m.author === 'agent' ? 'md' : '' });
      if (m.author === 'agent') renderMarkdown(doc, body, text);
      else renderText(doc, body, text);
    }
    return h(
      doc,
      'div',
      { className: body ? `msg ${m.author}` : `msg ${m.author} files-only` },
      h(doc, 'span', { className: 'sr' }, `${m.author === 'agent' ? t.support : t.you}: `),
      body,
      this.files.render(m.id, files),
      this.timeEl(m),
    );
  }

  // ---------------------------------------------------------------- AI answers (ADR-0019)

  /** Header subtitle, "Talk to a person", the feedback row and the follow-up email form. */
  private refreshAi(): void {
    const c = this.conversation;
    const subtitle = subtitleFor(this.opts.config, c, this.t);
    this.subtitleEl.textContent = subtitle;
    this.subtitleEl.hidden = subtitle === '';
    const canAsk = canAskForPerson(c);
    this.talkBtn.hidden = !canAsk;
    if (!canAsk) {
      this.clearSlow();
      this.actionStatus.textContent = '';
    }
    this.placeFeedback();
    this.renderFollowUp();
  }

  private placeFeedback(): void {
    const target = this.conversation ? feedbackTarget(this.messages, this.conversation.mode) : null;
    if (this.feedbackRow?.id === target) return;
    this.feedbackRow?.el.remove();
    this.feedbackRow = null;
    if (!target) return;
    const host = this.messageEls.get(target);
    if (!host) return;
    const t = this.t;
    const status = h(this.doc, 'p', { className: 'err', attrs: { role: 'status' } });
    const choose = (helpful: boolean) => () => void this.sendFeedback(helpful, row, status);
    const row = h(
      this.doc,
      'div',
      {
        className: 'feedback',
        attrs: { role: 'group', 'aria-label': t.feedbackGroup, 'data-testid': 'ai-feedback' },
      },
      h(this.doc, 'p', {}, t.feedbackPrompt),
      h(
        this.doc,
        'div',
        { className: 'feedback-actions' },
        h(
          this.doc,
          'button',
          { className: 'secondary', attrs: { type: 'button' }, on: { click: choose(true) } },
          t.feedbackYes,
        ),
        h(
          this.doc,
          'button',
          { className: 'secondary', attrs: { type: 'button' }, on: { click: choose(false) } },
          t.feedbackNo,
        ),
      ),
      status,
    );
    host.appendChild(row);
    this.feedbackRow = { id: target, el: row };
  }

  private async sendFeedback(
    helpful: boolean,
    row: HTMLElement,
    status: HTMLElement,
  ): Promise<void> {
    const target = this.feedbackRow;
    if (target?.el !== row || this.feedbackPending) return;
    this.feedbackPending = true;
    const buttons = [...row.querySelectorAll('button')];
    for (const b of buttons) b.disabled = true;
    status.textContent = '';
    const before = this.latestSystemLine();
    try {
      const res = await this.opts.api.feedback(target.id, helpful);
      this.applyConversation(res.conversation);
      this.retireFeedback();
      await this.afterAction(before);
    } catch (err) {
      if (this.conversationGone(err)) {
        this.endConversation();
        return;
      }
      if (
        err instanceof ApiError &&
        (err.reason === 'FEEDBACK_NOT_ALLOWED' || err.reason === 'AI_CHAT_STATE')
      ) {
        // The conversation moved on (answered, handed over or resolved): show what it is now.
        this.retireFeedback();
        await this.resync();
        this.focusNewSystemLine(before);
        return;
      }
      status.textContent =
        err instanceof ApiError && err.status === 429 ? this.t.rateLimited : this.t.actionFailed;
      for (const b of buttons) b.disabled = false;
    } finally {
      this.feedbackPending = false;
    }
  }

  /** The row goes once the server has the answer; the AI answer it belonged to keeps no row. */
  private retireFeedback(): void {
    const row = this.feedbackRow;
    if (!row) return;
    const m = this.messages.find((x) => x.id === row.id);
    if (m) m.askFeedback = false;
    row.el.remove();
    this.feedbackRow = null;
  }

  private async askForPerson(): Promise<void> {
    if (this.talkPending || !canAskForPerson(this.conversation)) return;
    this.talkPending = true;
    for (const b of [this.talkBtn, this.slowBtn]) {
      b.disabled = true;
      b.textContent = this.t.connecting;
    }
    this.actionStatus.textContent = '';
    const before = this.latestSystemLine();
    try {
      const res = await this.opts.api.requestHuman();
      this.applyConversation(res.conversation);
      await this.afterAction(before);
    } catch (err) {
      if (this.conversationGone(err)) {
        this.endConversation();
      } else if (err instanceof ApiError && err.reason === 'AI_CHAT_STATE') {
        // Already with the team (or resolved): show the current state.
        await this.resync();
        this.focusNewSystemLine(before);
      } else {
        this.actionStatus.textContent =
          err instanceof ApiError && err.status === 429 ? this.t.rateLimited : this.t.actionFailed;
      }
    } finally {
      this.talkPending = false;
      for (const b of [this.talkBtn, this.slowBtn]) {
        b.disabled = false;
        b.textContent = this.t.talkToPerson;
      }
    }
  }

  /** After a visitor action: fetch the system line it produced and move focus to it. */
  private async afterAction(before: HTMLElement | null): Promise<void> {
    try {
      await this.fetchNew();
    } catch {
      // The stream or the next poll delivers it.
    }
    this.focusNewSystemLine(before);
  }

  private latestSystemLine(): HTMLElement | null {
    const lines = this.log.querySelectorAll<HTMLElement>('.sys');
    return lines[lines.length - 1] ?? null;
  }

  /**
   * Focus moves to a system line only if the action produced one (newer than `before`); an old
   * line is never re-focused (it would be read out again). Otherwise focus stays in the composer.
   */
  private focusNewSystemLine(before: HTMLElement | null): void {
    if (!this.isOpen) return;
    const last = this.latestSystemLine();
    if (last && last !== before) {
      last.focus({ preventScroll: true });
      this.log.scrollTop = this.log.scrollHeight;
    } else if (!this.chatView.hidden) {
      this.composer.focus();
    }
  }

  /** The conversation was closed or no longer exists: retries would fail forever. */
  private conversationGone(err: unknown): boolean {
    return err instanceof ApiError && (err.reason === 'CONVERSATION_CLOSED' || err.status === 404);
  }

  /** Drops the ended conversation; the visitor's next message starts a new one. */
  private endConversation(): void {
    this.opts.api.dropSession();
    this.resetConversation();
    this.setStatus(this.t.conversationEnded);
  }

  /** Every conversation update goes through here: sticky human mode is applied once, centrally. */
  private setConversation(next: WidgetConversation): WidgetConversation {
    const merged = keepHuman(next, this.conversation, this.humanFor);
    if (humanForGood(merged)) this.humanFor = merged.id;
    this.conversation = merged;
    return merged;
  }

  private applyConversation(c: WidgetConversation): void {
    const wasAi = this.conversation?.mode === 'ai';
    const next = this.setConversation(c);
    if (wasAi && next.mode === 'human') this.hideTyping();
    this.refreshAi();
  }

  /**
   * Re-reads the conversation (mode, handover reason, follow-up email) and any missed message.
   * Resolves false when the read failed (callers that depend on it can say so).
   */
  private async resync(): Promise<boolean> {
    try {
      const res = await this.opts.api.conversation();
      if (!res.conversation || res.conversation.id !== this.conversation?.id) return true;
      this.applyConversation(res.conversation);
      this.appendMessages(res.messages, true);
      return true;
    } catch {
      // Best effort: the stream keeps delivering frames.
      return false;
    }
  }

  private startSlow(): void {
    this.clearSlow();
    if (!slowOfferDue(this.conversation, this.messages)) return;
    this.slowTimer = setTimeout(() => {
      // Re-checked when it fires: handed over or answered meanwhile means no offer.
      if (slowOfferDue(this.conversation, this.messages)) this.slowEl.hidden = false;
    }, SLOW_ANSWER_MS);
  }

  private clearSlow(): void {
    clearTimeout(this.slowTimer);
    this.slowTimer = undefined;
    this.slowEl.hidden = true;
  }

  private renderFollowUp(): void {
    const state = followUpState(this.conversation);
    const notice = this.followUpNotice;
    const key = state.show
      ? `${state.saved ?? ''}|${String(state.canChange)}|${String(this.followUpEditing)}|${notice}`
      : notice && `notice|${notice}`;
    if (key === this.followUpKey) return;
    this.followUpKey = key;
    const t = this.t;
    const doc = this.doc;
    const noticeEl = notice
      ? h(doc, 'p', { className: 'err', attrs: { role: 'alert' } }, notice)
      : null;
    this.followUpEl.hidden = !state.show && !noticeEl;
    if (!state.show) {
      this.followUpEl.replaceChildren(...(noticeEl ? [noticeEl] : []));
      return;
    }
    if (state.saved !== null && !this.followUpEditing) {
      const saved = h(
        doc,
        'p',
        { className: 'saved', attrs: { tabindex: '-1' } },
        fill(t.followUpSaved, { email: state.saved }),
      );
      const change = state.canChange
        ? h(
            doc,
            'button',
            {
              className: 'link-btn',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.followUpEditing = true;
                  this.followUpNotice = '';
                  this.renderFollowUp();
                  this.followUpEl.querySelector('input')?.focus();
                },
              },
            },
            t.followUpChange,
          )
        : null;
      const parts: HTMLElement[] = [saved];
      if (change) parts.push(change);
      if (noticeEl) parts.push(noticeEl);
      this.followUpEl.replaceChildren(...parts);
      return;
    }
    const inputId = uid('fu-email');
    const hintId = uid('fu-hint');
    const errorId = uid('fu-error');
    const input = h(doc, 'input', {
      attrs: {
        id: inputId,
        type: 'email',
        autocomplete: 'email',
        inputmode: 'email',
        maxlength: '254',
        'aria-describedby': hintId,
        ...(state.saved ? { value: state.saved } : {}),
      },
    });
    const error = h(doc, 'p', { className: 'err', attrs: { id: errorId, role: 'alert' } });
    const save = h(
      doc,
      'button',
      { className: 'secondary', attrs: { type: 'submit' } },
      t.followUpSave,
    );
    // Changing a saved email can be abandoned: back to the saved line, focus on it.
    const cancel =
      state.saved !== null
        ? h(
            doc,
            'button',
            {
              className: 'link-btn',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.followUpEditing = false;
                  this.renderFollowUp();
                  this.followUpEl.querySelector<HTMLElement>('.saved')?.focus();
                },
              },
            },
            t.followUpCancel,
          )
        : null;
    const form = h(
      doc,
      'form',
      {
        attrs: { novalidate: '' },
        on: {
          submit: (e) => {
            e.preventDefault();
            void this.saveFollowUp(input, error, save, hintId, errorId);
          },
        },
      },
      h(doc, 'p', { className: 'fu-title' }, t.followUpTitle),
      h(doc, 'label', { attrs: { for: inputId } }, t.followUpEmail),
      h(doc, 'div', { className: 'fu-row' }, input, save),
      h(doc, 'p', { className: 'hint', attrs: { id: hintId } }, t.followUpHint),
      cancel,
      error,
    );
    this.followUpEl.replaceChildren(...(noticeEl ? [form, noticeEl] : [form]));
  }

  private async saveFollowUp(
    input: HTMLInputElement,
    error: HTMLElement,
    save: HTMLButtonElement,
    hintId: string,
    errorId: string,
  ): Promise<void> {
    if (this.followUpPending) return;
    const email = input.value.trim();
    const invalid = (text: string) => {
      error.textContent = text;
      input.setAttribute('aria-invalid', 'true');
      input.setAttribute('aria-describedby', `${hintId} ${errorId}`);
      input.focus();
    };
    if (!isValidEmail(email)) {
      invalid(this.t.followUpInvalid);
      return;
    }
    input.removeAttribute('aria-invalid');
    input.setAttribute('aria-describedby', hintId);
    error.textContent = '';
    this.followUpPending = true;
    save.disabled = true;
    try {
      const res = await this.opts.api.followUpEmail(email);
      this.followUpEditing = false;
      this.followUpNotice = '';
      this.applyConversation(res.conversation);
      this.followUpEl.querySelector<HTMLElement>('.saved')?.focus({ preventScroll: true });
    } catch (err) {
      if (this.conversationGone(err)) {
        this.endConversation();
      } else if (err instanceof ApiError && (err.status === 400 || err.status === 422)) {
        invalid(this.t.followUpInvalid);
      } else if (err instanceof ApiError && err.reason === 'AI_CHAT_STATE') {
        // Kept as a notice: the re-render after the resync would wipe a message in the form.
        this.followUpNotice = this.t.followUpLimit;
        this.followUpEditing = false;
        this.renderFollowUp();
        await this.resync();
      } else {
        error.textContent =
          err instanceof ApiError && err.status === 429 ? this.t.rateLimited : this.t.actionFailed;
      }
    } finally {
      this.followUpPending = false;
      save.disabled = false;
    }
  }

  /** Whether another catch-up was requested while one ran (read through a call: async state). */
  private pendingCatchUp(): boolean {
    return this.catchUpAgain;
  }

  /** Fetches messages after the last one; concurrent triggers collapse into one extra round. */
  private fetchNew(): Promise<void> {
    if (this.catchUp) {
      this.catchUpAgain = true;
      return this.catchUp;
    }
    this.catchUp = (async () => {
      try {
        do {
          this.catchUpAgain = false;
          const messages = await this.opts.api.messagesAfter(this.lastId);
          this.appendMessages(messages, true);
        } while (this.pendingCatchUp());
      } finally {
        this.catchUp = null;
      }
    })();
    return this.catchUp;
  }

  // ---------------------------------------------------------------- sending

  private async sendFirst(): Promise<void> {
    const text = this.firstInput.value.trim();
    if (!text) {
      this.setStatus(this.t.emptyMessage);
      this.firstInput.focus();
      return;
    }
    if (await this.send(text, this.firstSend)) {
      this.firstInput.value = '';
      this.suggestionList.hidden = true;
      this.show('chat');
    }
  }

  private async sendReply(): Promise<void> {
    if (this.staged) {
      await this.sendStaged();
      return;
    }
    const text = this.composer.value.trim();
    if (!text) {
      this.setStatus(this.t.emptyMessage);
      return;
    }
    if (await this.send(text, this.composerSend)) {
      this.composer.value = '';
      this.composer.focus();
    }
  }

  private async send(text: string, button: HTMLButtonElement): Promise<boolean> {
    if (this.sending) return false;
    this.sending = true;
    button.disabled = true;
    button.textContent = this.t.sending;
    try {
      const res = await this.sendOnce(text);
      this.setStatus('');
      const first = !this.conversation;
      // A response that left the server before a handover still says `ai`: setConversation keeps
      // a chat that is already with the team in human mode.
      this.setConversation(res.conversation);
      this.appendMessages([res.message], false);
      this.refreshAi();
      if (first) this.startLive();
      this.startSlow();
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.reason === 'CONVERSATION_CLOSED') {
        this.opts.api.dropSession();
        this.resetConversation();
        this.firstInput.value = text;
        this.setStatus(this.t.conversationEnded);
        return false;
      }
      this.showError(err);
      return false;
    } finally {
      this.sending = false;
      button.disabled = false;
      button.textContent = this.t.send;
    }
  }

  /**
   * The picked file waits above the composer (thumbnail or type glyph, name, size, remove) until
   * the visitor sends it, with or without a caption. Type and size are checked here.
   */
  private stageFile(): void {
    const file = this.fileInput.files?.[0];
    this.fileInput.value = '';
    if (!file || this.sending) return;
    if (file.size > FILE_MAX_BYTES) {
      this.setStatus(this.t.fileTooLarge);
      return;
    }
    if (!FILE_TYPES.includes(file.type)) {
      this.setStatus(this.t.fileType);
      return;
    }
    this.clearStaged();
    this.setStatus('');
    const image = file.type.startsWith('image/');
    const url = image ? URL.createObjectURL(file) : null;
    this.staged = { file, url };
    const doc = this.doc;
    const t = this.t;
    const glyph = () =>
      h(doc, 'span', { className: 'file-glyph' }, icon(doc, image ? IMAGE_ICON : DOC_ICON));
    let preview: HTMLElement = glyph();
    if (url) {
      const img = h(doc, 'img', {
        className: 'staged-thumb',
        attrs: { src: url, alt: fill(t.previewOf, { name: file.name }) },
      });
      // A host page whose CSP refuses blob: images still gets the name and size.
      img.addEventListener('error', () => {
        img.replaceWith(glyph());
      });
      preview = img;
    }
    const removeLabel = fill(t.removeFile, { name: file.name });
    const remove = h(
      doc,
      'button',
      {
        className: 'icon-btn',
        attrs: {
          type: 'button',
          'aria-label': removeLabel,
          title: removeLabel,
          'data-testid': 'staged-remove',
        },
        on: {
          click: () => {
            this.clearStaged();
            this.announcer.textContent = fill(t.fileRemoved, { name: file.name });
            this.attachButton.focus();
          },
        },
      },
      icon(doc, CLOSE_ICON),
    );
    this.stagedEl.replaceChildren(
      preview,
      h(
        doc,
        'span',
        { className: 'file-text' },
        h(doc, 'span', { className: 'file-name', attrs: { title: file.name } }, file.name),
        h(doc, 'span', { className: 'file-size' }, fileLabel(file.type, file.size, t)),
      ),
      remove,
    );
    this.stagedEl.hidden = false;
    // The staged row takes room from the log: keep the latest message visible.
    this.log.scrollTop = this.log.scrollHeight;
    this.announcer.textContent = fill(t.fileReady, { name: file.name });
    this.composer.focus();
  }

  private clearStaged(): void {
    if (this.staged?.url) URL.revokeObjectURL(this.staged.url);
    this.staged = null;
    this.stagedEl.replaceChildren();
    this.stagedEl.hidden = true;
  }

  /** Sends the staged file, with the composer text (possibly empty) as its caption. */
  private async sendStaged(): Promise<void> {
    const staged = this.staged;
    if (!staged || this.sending) return;
    const { file } = staged;
    const caption = this.composer.value.trim();
    if (captionTooLong(caption)) {
      this.setStatus(this.t.captionTooLong);
      return;
    }
    this.sending = true;
    this.attachButton.disabled = true;
    this.composerSend.disabled = true;
    this.composerSend.textContent = this.t.sending;
    let sent = false;
    try {
      const send = () => this.opts.api.sendFile(file, file.name, caption);
      let res: { conversation: WidgetConversation; message: WidgetMessage };
      try {
        res = await send();
      } catch (err) {
        // The AI's hold on the chat changed meanwhile (see sendOnce): catch up, send once more.
        if (!(err instanceof ApiError && err.reason === 'AI_CHAT_STATE')) throw err;
        if (!(await this.resync())) throw err;
        res = await send();
      }
      sent = true;
      this.setStatus('');
      this.composer.value = '';
      if (this.staged === staged) this.clearStaged();
      const first = !this.conversation;
      // A file always reaches the team (the server hands an AI chat over first).
      this.setConversation(res.conversation);
      this.appendMessages([res.message], false);
      this.refreshAi();
      if (first) this.startLive();
    } catch (err) {
      // The file stays staged: the visitor can try again or remove it.
      this.setStatus(fileErrorMessage(err, this.t));
    } finally {
      this.sending = false;
      this.attachButton.disabled = false;
      this.composerSend.disabled = false;
      this.composerSend.textContent = this.t.send;
      if (sent) this.composer.focus();
    }
  }

  /**
   * POST the message. AI_CHAT_STATE means the server decided on a view that changed meanwhile
   * (e.g. the AI resolved or handed over a moment ago) and did not store it: catch up and send it
   * once more, without an error banner unless the catch-up itself fails.
   */
  private async sendOnce(
    text: string,
  ): Promise<{ conversation: WidgetConversation; message: WidgetMessage }> {
    try {
      return await this.opts.api.send(text);
    } catch (err) {
      if (!(err instanceof ApiError && err.reason === 'AI_CHAT_STATE')) throw err;
      if (!(await this.resync())) throw err;
      return this.opts.api.send(text);
    }
  }

  private onComposerInput(): void {
    const now = Date.now();
    if (!this.conversation || now - this.lastTypingSignal < TYPING_SIGNAL_MS) return;
    this.lastTypingSignal = now;
    this.opts.api.typing().catch(() => undefined);
  }

  // ---------------------------------------------------------------- suggestions & articles

  private onFirstInput(): void {
    if (!this.opts.config.kbSuggestions) return;
    clearTimeout(this.suggestTimer);
    const q = this.firstInput.value.trim();
    if (q.length < 3) {
      this.suggestSeq++;
      this.suggestionList.hidden = true;
      return;
    }
    this.suggestTimer = setTimeout(() => void this.suggest(q), SUGGEST_DEBOUNCE_MS);
  }

  private async suggest(q: string): Promise<void> {
    const seq = ++this.suggestSeq;
    try {
      const items = await this.opts.api.suggest(q);
      if (seq !== this.suggestSeq) return;
      this.renderSuggestions(items);
    } catch {
      // Suggestions are optional: a failure just shows none.
      if (seq === this.suggestSeq) this.suggestionList.hidden = true;
    }
  }

  private renderSuggestions(items: readonly WidgetArticleSuggestion[]): void {
    this.suggestionList.replaceChildren(
      ...items.slice(0, 5).map((s) =>
        h(
          this.doc,
          'li',
          {},
          h(
            this.doc,
            'button',
            {
              className: 'suggestion',
              attrs: { type: 'button' },
              on: { click: () => void this.openArticle(s.documentId) },
            },
            h(this.doc, 'strong', {}, s.title),
            h(this.doc, 'span', {}, s.snippet),
          ),
        ),
      ),
    );
    this.suggestionList.hidden = items.length === 0;
  }

  private async openArticle(documentId: string, opener: EventTarget | null = null): Promise<void> {
    try {
      const a = await this.opts.api.article(documentId);
      const body = h(this.doc, 'div', {});
      renderMarkdown(this.doc, body, a.body);
      this.articleBody.replaceChildren(h(this.doc, 'h3', {}, a.title), body);
      this.articleReturn = {
        view: this.chatView.hidden ? 'home' : 'chat',
        opener: opener instanceof HTMLElement ? opener : null,
      };
      this.show('article');
    } catch (err) {
      this.showError(err);
    }
  }

  /** Back to the view the article was opened from, with focus on the button that opened it. */
  private closeArticle(): void {
    const { view, opener } = this.articleReturn;
    this.show(view);
    if (opener?.isConnected && this.isOpen) opener.focus();
  }

  // ---------------------------------------------------------------- live updates

  private startLive(): void {
    if (this.live || !this.conversation) return;
    const controller = new AbortController();
    this.live = controller;
    this.readyFrames = 0;
    void this.runStream(controller);
  }

  private stopLive(): void {
    this.live?.abort();
    this.live = null;
    this.stopPolling();
  }

  private async runStream(controller: AbortController): Promise<void> {
    const aborted = () => controller.signal.aborted;
    while (!aborted()) {
      // Set from the frame callback: an object, so the flag is read after the await.
      const state = { healthy: false };
      try {
        await this.opts.api.stream((frame) => {
          if (frame.event === 'ready') {
            state.healthy = true;
            this.failures = 0;
            this.stopPolling();
            this.setStatus('');
          }
          this.onFrame(frame);
        }, controller.signal);
      } catch (err) {
        if (aborted()) return;
        if (err instanceof ApiError && err.status === 403) {
          this.showError(err);
          return;
        }
      }
      if (aborted()) return;
      const healthy = state.healthy;
      if (!healthy) this.failures++;
      if (this.failures >= 3) {
        if (this.isOpen) this.startPolling();
        await this.sleep(STREAM_RETRY_WHILE_POLLING_MS, controller.signal);
      } else {
        const delay = BACKOFF_MS[Math.min(this.failures, BACKOFF_MS.length - 1)] ?? 30_000;
        await this.sleep(healthy ? BACKOFF_MS[0] : delay, controller.signal);
      }
    }
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }

  private onFrame(frame: SseFrame): void {
    let data: unknown = null;
    try {
      data = JSON.parse(frame.data);
    } catch {
      data = null;
    }
    const obj = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
    switch (frame.event) {
      case 'ready':
        // After a reconnect the mode may have changed while the stream was down.
        if (++this.readyFrames > 1) void this.resync();
        else this.fetchNew().catch(() => undefined);
        return;
      case 'message':
        this.fetchNew().catch(() => undefined);
        return;
      case 'typing':
        if (obj['author'] === 'agent') this.showTyping(this.t.agentTyping);
        else if (obj['author'] === 'ai' && this.conversation?.mode === 'ai')
          this.showTyping(fill(this.t.aiTyping, { name: assistantName(this.opts.config, this.t) }));
        return;
      case 'conversation':
        if (this.conversation && typeof obj['status'] === 'string') {
          const mode = obj['mode'] === 'human' || obj['mode'] === 'ai' ? obj['mode'] : null;
          const next: WidgetConversation = {
            ...this.conversation,
            status: obj['status'] as WidgetConversation['status'],
            ...(mode ? { mode } : {}),
          };
          const flipped = next.mode !== this.conversation.mode;
          this.applyConversation(next);
          if (flipped) void this.resync();
        }
        return;
      default:
        return;
    }
  }

  private startPolling(): void {
    if (this.pollTimer || !this.conversation) return;
    this.pollTimer = setInterval(() => {
      if (!this.isOpen) {
        this.stopPolling();
        return;
      }
      this.fetchNew().catch(() => undefined);
    }, POLL_MS);
  }

  private stopPolling(): void {
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  private showTyping(text: string): void {
    this.typingEl.textContent = text;
    clearTimeout(this.typingTimer);
    this.typingTimer = setTimeout(() => {
      this.hideTyping();
    }, TYPING_SHOWN_MS);
  }

  private hideTyping(): void {
    clearTimeout(this.typingTimer);
    this.typingEl.textContent = '';
  }

  // ---------------------------------------------------------------- status

  private setStatus(text: string): void {
    this.statusEl.textContent = text;
  }

  private showError(err: unknown): void {
    if (err instanceof ApiError) {
      if (err.status === 429) this.setStatus(this.t.rateLimited);
      else if (
        err.reason === 'IDENTITY_INVALID' ||
        err.reason === 'IDENTITY_REQUIRED' ||
        err.reason === 'IDENTITY_EXPIRY_REQUIRED'
      )
        this.setStatus(this.t.identityRejected);
      else if (err.status === 403 || err.status === 404) this.setStatus(this.t.unavailable);
      else this.setStatus(this.t.failed);
      return;
    }
    this.setStatus(this.t.offline);
  }
}
