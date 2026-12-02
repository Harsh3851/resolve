import type {
  WidgetArticleSuggestion,
  WidgetConversation,
  WidgetMessage,
  WidgetPublicConfig,
} from '@resolve/shared';
import { ApiError, type Identity, type WidgetApi } from './api.js';
import { h, renderMarkdown, renderText, textOn } from './dom.js';
import { strings, type Strings } from './i18n.js';
import type { SseFrame } from './sse.js';
import { WIDGET_CSS } from './styles.js';

/*
 * Launcher + panel inside a shadow root. Three views: home (greeting, first message, KB
 * suggestions), article, and the conversation. Live updates come from the visitor stream with
 * catch-up by message id; after repeated stream failures it polls while the panel is open.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
const CHAT_ICON = 'M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2z';
const CLOSE_ICON =
  'M6.4 5 5 6.4 10.6 12 5 17.6 6.4 19l5.6-5.6 5.6 5.6 1.4-1.4-5.6-5.6L19 6.4 17.6 5 12 10.6z';
/** Material "attach_file" (Apache-2.0). */
const ATTACH_ICON =
  'M16.5 6v11.5c0 2.21-1.79 4-4 4s-4-1.79-4-4V5c0-1.38 1.12-2.5 2.5-2.5s2.5 1.12 2.5 2.5v10.5c0 .55-.45 1-1 1s-1-.45-1-1V6H10v9.5c0 1.38 1.12 2.5 2.5 2.5s2.5-1.12 2.5-2.5V5c0-2.21-1.79-4-4-4S7 2.79 7 5v12.5c0 3.04 2.46 5.5 5.5 5.5s5.5-2.46 5.5-5.5V6h-1.5z';
/** What the API stores (ADR-0022); the server verifies the bytes, this only saves a round trip. */
const FILE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'];
const FILE_MAX_BYTES = 2 * 1024 * 1024;
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;
const POLL_MS = 5_000;
const STREAM_RETRY_WHILE_POLLING_MS = 60_000;
const TYPING_SIGNAL_MS = 3_000;
const TYPING_SHOWN_MS = 6_000;
const SUGGEST_DEBOUNCE_MS = 400;

function icon(doc: Document, path: string): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const p = doc.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', path);
  svg.appendChild(p);
  return svg;
}

function formatSize(n: number): string {
  if (n < 1024) return `${String(n)} B`;
  if (n < 1024 * 1024) return `${String(Math.round(n / 1024))} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

let idSeq = 0;
const uid = (name: string) => `rs-${name}-${String(++idSeq)}`;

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
  private readonly announcer: HTMLElement;

  private isOpen = false;
  private loaded = false;
  private conversation: WidgetConversation | null = null;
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
      h(doc, 'label', { className: 'label', attrs: { for: firstId } }, t.helpLabel),
      this.firstInput,
      this.firstSend,
      this.suggestionList,
    );

    this.articleBody = h(doc, 'div', { className: 'article md' });
    this.articleView = h(
      doc,
      'div',
      { className: 'body' },
      h(
        doc,
        'button',
        {
          className: 'link-btn',
          attrs: { type: 'button' },
          on: {
            click: () => {
              this.show('home');
            },
          },
        },
        t.back,
      ),
      this.articleBody,
    );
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
        change: () => void this.sendFile(),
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
    this.chatView = h(
      doc,
      'div',
      { className: 'body chat' },
      this.log,
      this.typingEl,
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
        h(doc, 'h2', { className: 'title', attrs: { id: titleId } }, config.title),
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

    opts.api.onSessionReset = () => {
      this.resetConversation();
    };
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
    if (e.key === 'Escape') {
      e.preventDefault();
      this.close();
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
        this.conversation = res.conversation;
        this.appendMessages(res.messages, false);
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
    this.seen.clear();
    this.lastId = null;
    this.log.replaceChildren();
    this.show('home');
  }

  private appendMessages(messages: readonly WidgetMessage[], announce: boolean): void {
    for (const m of messages) {
      if (this.seen.has(m.id)) continue;
      this.seen.add(m.id);
      this.lastId = m.id;
      const body = h(this.doc, 'div', { className: m.author === 'agent' ? 'md' : '' });
      if (m.author === 'agent') renderMarkdown(this.doc, body, m.text);
      else renderText(this.doc, body, m.text);
      const files = m.attachments.map((a) =>
        h(this.doc, 'li', {}, `${this.t.attachment}: ${a.name} (${formatSize(a.size)})`),
      );
      const when = new Date(m.createdAt);
      const time = h(
        this.doc,
        'time',
        { attrs: { datetime: m.createdAt } },
        Number.isNaN(when.getTime())
          ? ''
          : when.toLocaleTimeString(this.opts.config.locale, {
              hour: '2-digit',
              minute: '2-digit',
            }),
      );
      this.log.appendChild(
        h(
          this.doc,
          'div',
          { className: `msg ${m.author}` },
          h(
            this.doc,
            'span',
            { className: 'sr' },
            `${m.author === 'agent' ? this.t.support : this.t.you}: `,
          ),
          body,
          ...(files.length ? [h(this.doc, 'ul', { className: 'files' }, ...files)] : []),
          time,
        ),
      );
      if (m.author === 'agent') {
        this.hideTyping();
        if (announce && !this.isOpen) {
          this.badge.hidden = false;
          this.announcer.textContent = this.t.newMessage;
        }
      }
    }
    this.log.scrollTop = this.log.scrollHeight;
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
      const res = await this.opts.api.send(text);
      this.setStatus('');
      const first = !this.conversation;
      this.conversation = res.conversation;
      this.appendMessages([res.message], false);
      if (first) this.startLive();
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

  /** Sends the picked file, with the composer text as its caption. */
  private async sendFile(): Promise<void> {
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
    this.sending = true;
    this.attachButton.disabled = true;
    this.composerSend.disabled = true;
    try {
      const res = await this.opts.api.sendFile(file, file.name, this.composer.value.trim());
      this.setStatus('');
      this.composer.value = '';
      const first = !this.conversation;
      this.conversation = res.conversation;
      this.appendMessages([res.message], false);
      if (first) this.startLive();
    } catch (err) {
      if (err instanceof ApiError && err.status === 415) this.setStatus(this.t.fileType);
      else if (err instanceof ApiError && err.status === 413) {
        // Storage allowance (STORAGE_*) or the file itself.
        this.setStatus(
          err.reason?.startsWith('STORAGE_') ? this.t.fileNotAccepted : this.t.fileTooLarge,
        );
      } else this.showError(err);
    } finally {
      this.sending = false;
      this.attachButton.disabled = false;
      this.composerSend.disabled = false;
      this.attachButton.focus();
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

  private async openArticle(documentId: string): Promise<void> {
    try {
      const a = await this.opts.api.article(documentId);
      const body = h(this.doc, 'div', {});
      renderMarkdown(this.doc, body, a.body);
      this.articleBody.replaceChildren(h(this.doc, 'h3', {}, a.title), body);
      this.show('article');
    } catch (err) {
      this.showError(err);
    }
  }

  // ---------------------------------------------------------------- live updates

  private startLive(): void {
    if (this.live || !this.conversation) return;
    const controller = new AbortController();
    this.live = controller;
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
      case 'message':
        this.fetchNew().catch(() => undefined);
        return;
      case 'typing':
        if (obj['author'] === 'agent') this.showTyping();
        return;
      case 'conversation':
        if (this.conversation && typeof obj['status'] === 'string') {
          this.conversation = {
            ...this.conversation,
            status: obj['status'] as WidgetConversation['status'],
          };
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

  private showTyping(): void {
    this.typingEl.textContent = this.t.typing;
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
      else if (err.reason === 'IDENTITY_INVALID' || err.reason === 'IDENTITY_REQUIRED')
        this.setStatus(this.t.identityRejected);
      else if (err.status === 403 || err.status === 404) this.setStatus(this.t.unavailable);
      else this.setStatus(this.t.failed);
      return;
    }
    this.setStatus(this.t.offline);
  }
}
