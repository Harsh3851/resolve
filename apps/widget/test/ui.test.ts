import type {
  WidgetConversation,
  WidgetConversationResponse,
  WidgetMessage,
  WidgetPublicConfig,
} from '@resolve/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SLOW_ANSWER_MS } from '../src/ai.js';
import { ApiError, type WidgetApi } from '../src/api.js';
import { strings } from '../src/i18n.js';
import type { SseFrame } from '../src/sse.js';
import { ChatWidget } from '../src/ui.js';
import { FakeDocument, type FakeElement, fakeWindow, installDomGlobals } from './widget-dom.js';

/*
 * The real ChatWidget class on a DOM double: sticky human mode under racing responses, the
 * slow-answer timer, feedback double-submit and the error paths that end a conversation.
 */

const t = strings('en');
const CONVERSATION_ID = 'c'.repeat(24);

const config: WidgetPublicConfig = {
  title: 'Acme help',
  greeting: '',
  accentColor: '#0f766e',
  position: 'right',
  locale: 'en',
  kbSuggestions: false,
  identityMode: 'off',
  ai: { enabled: true, assistantName: 'Asha' },
};

const aiConversation = (over: Partial<WidgetConversation> = {}): WidgetConversation => ({
  id: CONVERSATION_ID,
  status: 'open',
  createdAt: '2026-12-02T10:00:00.000Z',
  mode: 'ai',
  handoverReason: null,
  followUpEmail: null,
  followUpEmailChangesLeft: 3,
  ...over,
});

let seq = 0;
const message = (over: Partial<WidgetMessage>): WidgetMessage => ({
  id: (++seq).toString(16).padStart(24, '0'),
  author: 'visitor',
  text: 'hi',
  attachments: [],
  createdAt: '2026-12-02T10:00:00.000Z',
  ...over,
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A visitor API double backed by a tiny in-memory server. */
class FakeApi {
  conversation: WidgetConversation | null = null;
  messages: WidgetMessage[] = [];
  push: ((frame: SseFrame) => void) | null = null;
  dropped = 0;
  failMessagesAfter = false;
  failConversation = false;
  onSessionReset: () => void = () => undefined;

  readonly calls = { feedback: 0, requestHuman: 0, followUpEmail: 0, send: 0, sendFile: 0 };
  /** A file reaches the team: the server hands an AI chat over before storing it. */
  sendFileImpl: (
    file: Blob,
    name: string,
    text: string,
  ) => Promise<{ conversation: WidgetConversation; message: WidgetMessage }> = (
    file,
    name,
    text,
  ) => {
    const m = message({
      author: 'visitor',
      text,
      attachments: [
        {
          id: 'f'.repeat(24),
          name,
          size: file.size,
          contentType: file.type,
          previewable: false,
        },
      ],
    });
    this.handOver('attachment_sent');
    this.messages.push(m);
    return Promise.resolve({
      conversation: { ...(this.conversation ?? aiConversation()) },
      message: m,
    });
  };
  sendImpl: (
    text: string,
  ) => Promise<{ conversation: WidgetConversation; message: WidgetMessage }> = (text) => {
    const m = message({ author: 'visitor', text });
    this.messages.push(m);
    this.conversation ??= aiConversation();
    return Promise.resolve({ conversation: { ...this.conversation }, message: m });
  };
  feedbackImpl: () => Promise<{ conversation: WidgetConversation }> = () =>
    Promise.resolve({ conversation: { ...(this.conversation ?? aiConversation()) } });
  requestHumanImpl: () => Promise<{ conversation: WidgetConversation }> = () => {
    this.handOver();
    return Promise.resolve({ conversation: { ...(this.conversation ?? aiConversation()) } });
  };
  followUpImpl: (email: string) => Promise<{ conversation: WidgetConversation }> = (email) => {
    const c = this.conversation ?? aiConversation();
    this.conversation = {
      ...c,
      followUpEmail: email,
      followUpEmailChangesLeft: c.followUpEmailChangesLeft - 1,
    };
    return Promise.resolve({ conversation: { ...this.conversation } });
  };

  handOver(reason: WidgetConversation['handoverReason'] = 'customer_requested'): void {
    this.conversation = {
      ...(this.conversation ?? aiConversation()),
      mode: 'human',
      handoverReason: reason,
    };
    this.messages.push(message({ author: 'system', kind: 'handover', text: 'Connecting you.' }));
  }

  frame(event: string, data: unknown = {}): void {
    this.push?.({ event, data: JSON.stringify(data) });
  }

  // ------------------------------------------------ WidgetApi surface used by ChatWidget

  conversationCall(): Promise<WidgetConversationResponse> {
    if (this.failConversation) return Promise.reject(new TypeError('offline'));
    return Promise.resolve({
      conversation: this.conversation ? { ...this.conversation } : null,
      messages: [...this.messages],
    });
  }

  messagesAfter(after: string | null): Promise<WidgetMessage[]> {
    if (this.failMessagesAfter) return Promise.reject(new TypeError('offline'));
    const i = after === null ? -1 : this.messages.findIndex((m) => m.id === after);
    return Promise.resolve(this.messages.slice(i + 1));
  }

  send(text: string) {
    this.calls.send++;
    return this.sendImpl(text);
  }

  sendFile(file: Blob, name: string, text: string) {
    this.calls.sendFile++;
    return this.sendFileImpl(file, name, text);
  }

  /** Every file read: `${messageId}/${attachmentId}/${disposition}`. */
  readonly reads: string[] = [];
  attachmentImpl: (messageId: string, attachmentId: string) => Promise<Blob> = () =>
    Promise.resolve(new Blob(['png bytes'], { type: 'image/png' }));

  attachment(messageId: string, attachmentId: string, disposition: string): Promise<Blob> {
    this.reads.push(`${messageId}/${attachmentId}/${disposition}`);
    return this.attachmentImpl(messageId, attachmentId);
  }

  feedback() {
    this.calls.feedback++;
    return this.feedbackImpl();
  }

  requestHuman() {
    this.calls.requestHuman++;
    return this.requestHumanImpl();
  }

  followUpEmail(email: string) {
    this.calls.followUpEmail++;
    return this.followUpImpl(email);
  }

  /** Long-lived stream: the test pushes frames; it ends only when the widget aborts it. */
  stream(onFrame: (frame: SseFrame) => void, signal: AbortSignal): Promise<void> {
    this.push = onFrame;
    onFrame({ event: 'ready', data: '{}' });
    return new Promise((resolve) => {
      signal.addEventListener('abort', () => {
        resolve();
      });
    });
  }

  typing(): Promise<void> {
    return Promise.resolve();
  }

  dropSession(): void {
    this.dropped++;
  }

  setIdentity(): boolean {
    return false;
  }

  asApi(): WidgetApi {
    const api = this as unknown as Record<string, unknown>;
    return Object.assign(Object.create(null) as object, {
      conversation: () => this.conversationCall(),
      messagesAfter: (after: string | null) => this.messagesAfter(after),
      send: (text: string) => this.send(text),
      sendFile: (file: Blob, name: string, text: string) => this.sendFile(file, name, text),
      attachment: (messageId: string, attachmentId: string, disposition: string) =>
        this.attachment(messageId, attachmentId, disposition),
      feedback: () => this.feedback(),
      requestHuman: () => this.requestHuman(),
      followUpEmail: (email: string) => this.followUpEmail(email),
      stream: (onFrame: (frame: SseFrame) => void, signal: AbortSignal) =>
        this.stream(onFrame, signal),
      typing: () => this.typing(),
      dropSession: () => {
        this.dropSession();
      },
      setIdentity: () => this.setIdentity(),
      set onSessionReset(fn: () => void) {
        api['onSessionReset'] = fn;
      },
    }) as unknown as WidgetApi;
  }
}

/** The element, or a test failure naming what was missing. */
function must(el: FakeElement | null | undefined, what = 'element'): FakeElement {
  if (!el) throw new Error(`missing ${what}`);
  return el;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

function setup() {
  const doc = new FakeDocument();
  const api = new FakeApi();
  const widget = new ChatWidget({
    doc: doc as unknown as Document,
    win: fakeWindow as unknown as Window,
    api: api.asApi(),
    config,
    openShadow: true,
  });
  widget.mount();
  const host = must(doc.body.querySelector('resolve-chat-widget'));
  const root = must(host.shadow);
  const q = (selector: string): FakeElement => {
    const el = root.querySelector(selector);
    if (!el) throw new Error(`no ${selector}`);
    return el;
  };
  const [firstInput, composer] = root.querySelectorAll('textarea') as [FakeElement, FakeElement];
  const [firstSend, composerSend] = root.querySelectorAll('button.primary') as [
    FakeElement,
    FakeElement,
  ];
  const ui = {
    subtitle: () => q('[data-testid="subtitle"]'),
    talk: () => q('.talk'),
    slow: () => q('[data-testid="ai-slow"]'),
    followUp: () => q('[data-testid="follow-up"]'),
    feedback: () => root.querySelector('[data-testid="ai-feedback"]'),
    status: () => q('.status'),
    systemLines: () => root.querySelectorAll('.sys'),
    composer,
  };

  async function start(text = 'How do I reset my password?'): Promise<void> {
    widget.open();
    await flush();
    firstInput.value = text;
    firstSend.click();
    await flush();
  }

  async function reply(text: string): Promise<void> {
    composer.value = text;
    composerSend.click();
    await flush();
  }

  async function aiAnswers(): Promise<WidgetMessage> {
    const answer = message({ author: 'ai', text: 'Open Settings.', askFeedback: true });
    api.messages.push(answer);
    api.frame('message', { id: answer.id, author: 'ai' });
    await flush();
    return answer;
  }

  /** Picks a file in the hidden file input, as the browser does after the attach button. */
  async function pickFile(file: { name: string; size: number; type: string }): Promise<void> {
    const input = q('input[type="file"]') as FakeElement & { files: unknown };
    input.files = [file];
    input.dispatch('change');
    await flush();
  }

  return { doc, api, widget, root, ui, start, reply, aiAnswers, pickFile };
}

beforeEach(() => {
  installDomGlobals();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ChatWidget sticky human mode', () => {
  it('a stale POST response never flips a handed-over chat back to AI', async () => {
    const { api, ui, start, aiAnswers } = setup();
    await start();
    await aiAnswers();
    expect(ui.subtitle().textContent).toBe('Asha (AI) · You can ask for a person any time');

    // The server hands over at once; the stream frames land before the slow POST response.
    const slowPost = deferred<{ conversation: WidgetConversation; message: WidgetMessage }>();
    api.sendImpl = (text) => {
      const m = message({ author: 'visitor', text });
      api.messages.push(m);
      const stale = { ...(api.conversation ?? aiConversation()), mode: 'ai' as const };
      api.handOver();
      void Promise.resolve().then(() => {
        api.frame('message', { author: 'system' });
        api.frame('conversation', { status: 'open', mode: 'human' });
      });
      return slowPost.promise.then(() => ({ conversation: stale, message: m }));
    };
    const { composer } = ui;
    composer.value = 'agent se baat karni hai';
    must(composer.parent?.querySelector('button.primary')).click();
    await flush();
    expect(ui.systemLines().at(-1)?.getAttribute('data-kind')).toBe('handover');
    expect(ui.subtitle().textContent).toBe('Support team');

    slowPost.resolve({ conversation: aiConversation(), message: message({}) });
    await flush();
    expect(ui.subtitle().textContent).toBe('Support team');
    expect(ui.talk().hidden).toBe(true);
    expect(ui.followUp().hidden).toBe(false);

    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_MS + 1_000);
    expect(ui.slow().hidden).toBe(true);
    expect(ui.subtitle().textContent).toBe('Support team');
  });

  it('a handover line alone (before any conversation frame) makes the chat human for good', async () => {
    const { api, ui, start, reply } = setup();
    await start();
    // Handover line delivered; the server copy read back still says `ai` (replica lag).
    api.handOver();
    const lagging = {
      ...(api.conversation ?? aiConversation()),
      mode: 'ai' as const,
      handoverReason: null,
    };
    const real = api.conversation;
    api.conversation = lagging;
    api.frame('message', { author: 'system' });
    await flush();
    api.conversation = real;
    expect(ui.talk().hidden).toBe(true);

    // A later message whose response still says `ai` (and a stale conversation frame).
    api.sendImpl = (text) => {
      const m = message({ author: 'visitor', text });
      api.messages.push(m);
      return Promise.resolve({ conversation: aiConversation(), message: m });
    };
    await reply('still there?');
    api.frame('conversation', { status: 'open', mode: 'ai' });
    await flush();
    expect(ui.subtitle().textContent).toBe('Support team');
    expect(ui.talk().hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_MS + 1_000);
    expect(ui.slow().hidden).toBe(true);
  });

  it('a teammate reply also ends AI mode for good', async () => {
    const { api, ui, start } = setup();
    await start();
    api.messages.push(message({ author: 'agent', text: 'Hello, Ravi here.' }));
    api.frame('message', { author: 'agent' });
    await flush();
    api.frame('conversation', { status: 'open', mode: 'ai' });
    await flush();
    expect(ui.talk().hidden).toBe(true);
  });
});

describe('ChatWidget slow-answer offer', () => {
  it('appears after 20 s of waiting on the AI, and goes when the answer arrives', async () => {
    const { ui, start, aiAnswers } = setup();
    await start();
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_MS - 1);
    expect(ui.slow().hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(ui.slow().hidden).toBe(false);
    await aiAnswers();
    expect(ui.slow().hidden).toBe(true);
  });

  it('an intro line does not count as an answer, a handover does', async () => {
    const { api, ui, start } = setup();
    await start();
    api.messages.push(message({ author: 'system', kind: 'intro', text: 'Asha here.' }));
    api.frame('message');
    await flush();
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_MS);
    expect(ui.slow().hidden).toBe(false);

    api.handOver();
    api.frame('message');
    await flush();
    expect(ui.slow().hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_MS);
    expect(ui.slow().hidden).toBe(true);
  });
});

describe('ChatWidget feedback', () => {
  it('sends one feedback however often the buttons are pressed', async () => {
    const { api, ui, start, aiAnswers } = setup();
    await start();
    await aiAnswers();
    const pending = deferred<{ conversation: WidgetConversation }>();
    api.feedbackImpl = () => pending.promise;
    const row = must(ui.feedback());
    const [yes, no] = row.querySelectorAll('button') as [FakeElement, FakeElement];
    yes.click();
    yes.click();
    no.click();
    // The buttons are disabled while it is in flight; a direct second call is ignored too.
    yes.disabled = false;
    yes.click();
    await flush();
    expect(api.calls.feedback).toBe(1);
    pending.resolve({ conversation: aiConversation({ status: 'resolved' }) });
    await flush();
    expect(ui.feedback()).toBeNull();
    expect(api.calls.feedback).toBe(1);
  });

  it('a closed conversation ends the chat instead of offering endless retries', async () => {
    const { api, ui, root, start, aiAnswers } = setup();
    await start();
    await aiAnswers();
    api.feedbackImpl = () =>
      Promise.reject(new ApiError(409, 'CONFLICT', 'CONVERSATION_CLOSED', 'closed'));
    must(must(ui.feedback()).querySelector('button')).click();
    await flush();
    expect(api.dropped).toBe(1);
    expect(ui.status().textContent).toBe(t.conversationEnded);
    expect(root.querySelector('.body.chat')?.hidden).toBe(true);
  });

  it('a 404 (conversation gone) ends the chat too', async () => {
    const { api, ui, start, aiAnswers } = setup();
    await start();
    await aiAnswers();
    api.feedbackImpl = () => Promise.reject(new ApiError(404, 'NOT_FOUND', undefined, 'gone'));
    must(must(ui.feedback()).querySelector('button')).click();
    await flush();
    expect(api.dropped).toBe(1);
    expect(ui.status().textContent).toBe(t.conversationEnded);
  });

  it('a 500 keeps the row with a retry message', async () => {
    const { api, ui, start, aiAnswers } = setup();
    await start();
    await aiAnswers();
    api.feedbackImpl = () => Promise.reject(new ApiError(500, 'INTERNAL', undefined, 'x'));
    const row = must(ui.feedback());
    must(row.querySelector('button')).click();
    await flush();
    expect(row.querySelector('[role="status"]')?.textContent).toBe(t.actionFailed);
    expect(must(row.querySelector('button')).disabled).toBe(false);
    expect(api.dropped).toBe(0);
  });
});

describe('ChatWidget follow-up email', () => {
  async function handedOver(saved: string | null, changesLeft: number) {
    const s = setup();
    s.api.conversation = aiConversation({
      mode: 'human',
      handoverReason: 'customer_requested',
      followUpEmail: saved,
      followUpEmailChangesLeft: changesLeft,
    });
    s.api.messages = [
      message({ author: 'visitor', text: 'agent please' }),
      message({ author: 'system', kind: 'handover', text: 'Connecting you.' }),
    ];
    s.widget.open();
    await flush();
    return s;
  }

  it('keeps "can no longer be changed" visible after the resync', async () => {
    const { api, ui, doc } = await handedOver('a@shop.example', 1);
    const change = must(ui.followUp().querySelector('button'));
    expect(change.textContent).toBe(t.followUpChange);
    change.click();
    const input = must(ui.followUp().querySelector('input'));
    expect(doc.activeElement).toBe(input);
    input.value = 'b@shop.example';
    api.followUpImpl = () => {
      api.conversation = { ...(api.conversation ?? aiConversation()), followUpEmailChangesLeft: 0 };
      return Promise.reject(new ApiError(409, 'CONFLICT', 'AI_CHAT_STATE', 'limit'));
    };
    must(ui.followUp().querySelector('button[type="submit"]')).click();
    await flush();
    expect(ui.followUp().textContent).toContain(t.followUpLimit);
    expect(ui.followUp().textContent).toContain('a@shop.example');
    expect(ui.followUp().querySelector('input')).toBeNull();
  });

  it('"Change email" can be cancelled back to the saved address', async () => {
    const { ui, doc } = await handedOver('a@shop.example', 2);
    must(ui.followUp().querySelector('button')).click();
    const buttons = ui.followUp().querySelectorAll('button');
    must(buttons.find((b) => b.textContent === t.followUpCancel)).click();
    expect(ui.followUp().querySelector('input')).toBeNull();
    expect(doc.activeElement).toBe(ui.followUp().querySelector('.saved'));
  });

  it('is offered from the server state alone (no client-side identity gate)', async () => {
    const { ui } = await handedOver(null, 3);
    expect(ui.followUp().hidden).toBe(false);
    const signedIn = await handedOver(null, 0);
    expect(signedIn.ui.followUp().hidden).toBe(true);
  });

  it('a closed conversation ends the chat', async () => {
    const { api, ui } = await handedOver(null, 3);
    api.followUpImpl = () =>
      Promise.reject(new ApiError(409, 'CONFLICT', 'CONVERSATION_CLOSED', 'closed'));
    must(ui.followUp().querySelector('input')).value = 'a@shop.example';
    must(ui.followUp().querySelector('button[type="submit"]')).click();
    await flush();
    expect(api.dropped).toBe(1);
    expect(ui.status().textContent).toBe(t.conversationEnded);
  });
});

describe('ChatWidget send on a stale view', () => {
  it('AI_CHAT_STATE: catches up and sends once more, with no error shown', async () => {
    const { api, ui, start, reply } = setup();
    await start();
    const original = api.sendImpl;
    let refusals = 1;
    api.sendImpl = (text) => {
      if (refusals-- > 0)
        return Promise.reject(new ApiError(409, 'CONFLICT', 'AI_CHAT_STATE', 'changed'));
      return original(text);
    };
    await reply('one more question');
    expect(api.calls.send).toBe(3);
    expect(ui.status().textContent).toBe('');
    expect(ui.composer.value).toBe('');
    expect(api.messages.at(-1)?.text).toBe('one more question');
  });

  it('shows the error and keeps the text when the catch-up fails', async () => {
    const { api, ui, start, reply } = setup();
    await start();
    api.sendImpl = () => Promise.reject(new ApiError(409, 'CONFLICT', 'AI_CHAT_STATE', 'changed'));
    api.failConversation = true;
    await reply('one more question');
    expect(api.calls.send).toBe(2);
    expect(ui.status().textContent).toBe(t.failed);
    expect(ui.composer.value).toBe('one more question');
  });
});

describe('ChatWidget files (ADR-0023)', () => {
  const png = { name: 'error.png', size: 2_000, type: 'image/png' };
  const pdf = { name: 'invoice.pdf', size: 40_960, type: 'application/pdf' };
  let made: string[];
  let revoked: string[];

  beforeEach(() => {
    made = [];
    revoked = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      const url = `blob:test/${String(made.length + 1)}`;
      made.push(url);
      return url;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
      revoked.push(url);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const send = (root: FakeElement) => must(root.querySelectorAll('button.primary')[1], 'Send');
  const staged = (root: FakeElement) => must(root.querySelector('[data-testid="staged-file"]'));

  /** A team message with these files, delivered over the stream. */
  async function teamSends(
    s: ReturnType<typeof setup>,
    attachments: WidgetMessage['attachments'],
    text = '',
  ): Promise<WidgetMessage> {
    const m = message({ author: 'agent', text, attachments });
    s.api.messages.push(m);
    s.api.frame('message', { id: m.id, author: 'agent' });
    await flush();
    return m;
  }

  const image = (over: Partial<WidgetMessage['attachments'][number]> = {}) => ({
    id: 'a'.repeat(24),
    name: 'checkout-error.png',
    size: 485 * 1024,
    contentType: 'image/png',
    previewable: true,
    ...over,
  });

  describe('staging a file in the composer', () => {
    it('shows the picked image (thumbnail, name, size, remove) and sends nothing yet', async () => {
      const s = setup();
      await s.start();
      await s.pickFile(png);
      expect(s.api.calls.sendFile).toBe(0);
      const box = staged(s.root);
      expect(box.visible).toBe(true);
      expect(box.textContent).toContain('error.png');
      expect(box.textContent).toContain('Image · 2 KB');
      expect(box.querySelector('img')?.getAttribute('src')).toBe(made[0]);
      expect(box.querySelector('img')?.getAttribute('alt')).toBe('Preview of error.png');
      expect(box.querySelector('[data-testid="staged-remove"]')?.getAttribute('aria-label')).toBe(
        'Remove error.png',
      );
      expect(s.doc.activeElement).toBe(s.ui.composer);
    });

    it('a PDF gets a type glyph and no blob: URL', async () => {
      const s = setup();
      await s.start();
      await s.pickFile(pdf);
      expect(staged(s.root).querySelector('img')).toBeNull();
      expect(staged(s.root).querySelector('.file-glyph')).not.toBeNull();
      expect(staged(s.root).textContent).toContain('PDF · 40 KB');
      expect(made).toEqual([]);
    });

    it('Send sends it with the caption; the staged file and the caption are cleared', async () => {
      const s = setup();
      await s.start();
      await s.pickFile(png);
      s.ui.composer.value = 'This is what I see';
      send(s.root).click();
      await flush();
      expect(s.api.calls.sendFile).toBe(1);
      expect(s.api.messages.at(-1)).toMatchObject({
        text: 'This is what I see',
        attachments: [{ name: 'error.png' }],
      });
      expect(staged(s.root).visible).toBe(false);
      expect(revoked).toContain(made[0]);
      expect(s.ui.composer.value).toBe('');
      expect(s.ui.status().textContent).toBe('');
      expect(s.ui.subtitle().textContent).not.toContain('Asha');
    });

    it('Enter sends a file without a caption, and the message shows no text bubble', async () => {
      const s = setup();
      await s.start();
      await s.pickFile(pdf);
      s.ui.composer.dispatch('keydown', { key: 'Enter' });
      await flush();
      expect(s.api.calls.sendFile).toBe(1);
      expect(s.api.messages.at(-1)?.text).toBe('');
      const bubble = must(s.root.querySelectorAll('.msg.visitor').at(-1));
      expect(bubble.className).toContain('files-only');
      expect(bubble.textContent).not.toContain('Attached');
      expect(bubble.querySelector('[data-testid="file-chip"]')?.textContent).toContain(
        'invoice.pdf',
      );
    });

    it('remove drops it: URL revoked, nothing sent, an empty Send asks for a message', async () => {
      const s = setup();
      await s.start();
      await s.pickFile(png);
      must(s.root.querySelector('[data-testid="staged-remove"]')).click();
      expect(staged(s.root).visible).toBe(false);
      expect(revoked).toEqual([made[0]]);
      send(s.root).click();
      await flush();
      expect(s.api.calls.sendFile).toBe(0);
      expect(s.ui.status().textContent).toBe(t.emptyMessage);
    });

    it('picking another file replaces the staged one (and revokes its URL)', async () => {
      const s = setup();
      await s.start();
      await s.pickFile(png);
      await s.pickFile({ ...png, name: 'second.webp', type: 'image/webp' });
      expect(revoked).toEqual([made[0]]);
      expect(staged(s.root).textContent).toContain('second.webp');
      expect(staged(s.root).textContent).not.toContain('error.png');
    });

    it('refuses a wrong type or an oversized file before staging it', async () => {
      const s = setup();
      await s.start();
      await s.pickFile({ name: 'a.gif', size: 100, type: 'image/gif' });
      expect(s.ui.status().textContent).toBe(t.fileType);
      await s.pickFile({ ...png, size: 3 * 1024 * 1024 });
      expect(s.ui.status().textContent).toBe(t.fileTooLarge);
      expect(staged(s.root).visible).toBe(false);
      expect(s.api.calls.sendFile).toBe(0);
    });

    it('a staged thumbnail the host CSP refuses falls back to the glyph', async () => {
      const s = setup();
      await s.start();
      await s.pickFile(png);
      must(staged(s.root).querySelector('img')).dispatch('error');
      expect(staged(s.root).querySelector('img')).toBeNull();
      expect(staged(s.root).querySelector('.file-glyph')).not.toBeNull();
      expect(staged(s.root).textContent).toContain('error.png');
    });

    it('a refused file stays staged with its caption, to retry or remove', async () => {
      const s = setup();
      await s.start();
      s.api.sendFileImpl = () => Promise.reject(new ApiError(415, 'UNSUPPORTED', undefined, 'no'));
      await s.pickFile(png);
      s.ui.composer.value = 'caption';
      send(s.root).click();
      await flush();
      expect(s.ui.status().textContent).toBe(t.fileType);
      expect(staged(s.root).visible).toBe(true);
      expect(s.ui.composer.value).toBe('caption');
      expect(revoked).toEqual([]);
    });

    it('AI_CHAT_STATE: catches up and sends the file once more, with no error shown', async () => {
      const s = setup();
      await s.start();
      const original = s.api.sendFileImpl;
      let refusals = 1;
      s.api.sendFileImpl = (file, name, text) => {
        if (refusals-- > 0)
          return Promise.reject(new ApiError(409, 'CONFLICT', 'AI_CHAT_STATE', 'changed'));
        return original(file, name, text);
      };
      await s.pickFile(png);
      s.ui.composer.value = 'caption';
      send(s.root).click();
      await flush();
      expect(s.api.calls.sendFile).toBe(2);
      expect(s.ui.status().textContent).toBe('');
      expect(s.ui.composer.value).toBe('');
      expect(s.api.messages.at(-1)?.attachments).toMatchObject([
        { name: 'error.png', size: 2_000 },
      ]);
    });

    it('shows the file error and keeps the caption when the catch-up fails', async () => {
      const s = setup();
      await s.start();
      s.api.sendFileImpl = () =>
        Promise.reject(new ApiError(409, 'CONFLICT', 'AI_CHAT_STATE', 'changed'));
      s.api.failConversation = true;
      await s.pickFile(png);
      s.ui.composer.value = 'caption';
      send(s.root).click();
      await flush();
      expect(s.api.calls.sendFile).toBe(1);
      expect(s.ui.status().textContent).toBe(t.failed);
      expect(s.ui.composer.value).toBe('caption');
    });

    it('a second refusal after the catch-up is shown, not retried again', async () => {
      const s = setup();
      await s.start();
      s.api.sendFileImpl = () =>
        Promise.reject(new ApiError(409, 'CONFLICT', 'AI_CHAT_STATE', 'changed'));
      await s.pickFile(png);
      send(s.root).click();
      await flush();
      expect(s.api.calls.sendFile).toBe(2);
      expect(s.ui.status().textContent).toBe(t.failed);
    });
  });

  describe('files in the conversation', () => {
    it('an image becomes a thumbnail fetched with the token and shown through a blob: URL', async () => {
      const s = setup();
      await s.start();
      const m = await teamSends(s, [image()]);
      expect(s.api.reads).toEqual([`${m.id}/${'a'.repeat(24)}/inline`]);
      const thumb = must(s.root.querySelector('[data-testid="file-thumb"]'));
      const img = must(thumb.querySelector('img'));
      expect(img.getAttribute('src')).toBe(made[0]);
      expect(img.getAttribute('alt')).toBe('Preview of checkout-error.png');
      expect(thumb.getAttribute('aria-label')).toBe('View image checkout-error.png');
      // Nothing to open until it decodes.
      expect(thumb.disabled).toBe(true);
      img.dispatch('load');
      expect(thumb.disabled).toBe(false);
      const card = must(s.root.querySelector('[data-testid="file-card"]'));
      expect(card.className).toBe('file-card');
      expect(card.textContent).toContain('Image · 485 KB');
    });

    it('a decoded thumbnail keeps the latest message in view, unless the visitor scrolled up', async () => {
      const s = setup();
      await s.start();
      await teamSends(s, [image()]);
      const log = must(s.root.querySelector('[role="log"]'));
      // Near the end: the log follows the taller thumbnail.
      Object.assign(log, { scrollHeight: 900, clientHeight: 400, scrollTop: 400 });
      must(s.root.querySelector('[data-testid="file-thumb-img"]')).dispatch('load');
      expect(log.scrollTop).toBe(900);
      // Reading older messages: left where it is.
      await teamSends(s, [image({ id: 'd'.repeat(24) })]);
      Object.assign(log, { scrollHeight: 2_000, clientHeight: 400, scrollTop: 100 });
      must(s.root.querySelectorAll('[data-testid="file-thumb-img"]')[1]).dispatch('load');
      expect(log.scrollTop).toBe(100);
    });

    it('the viewer: a modal dialog over the panel, focus on Close, Escape closes it, not the chat', async () => {
      const s = setup();
      await s.start();
      await teamSends(s, [image()]);
      const thumb = must(s.root.querySelector('[data-testid="file-thumb"]'));
      must(thumb.querySelector('img')).dispatch('load');
      thumb.click();
      const viewer = must(s.root.querySelector('[data-testid="file-viewer"]'));
      expect(viewer.getAttribute('role')).toBe('dialog');
      expect(viewer.getAttribute('aria-modal')).toBe('true');
      const title = must(viewer.querySelector('h3'));
      expect(viewer.getAttribute('aria-labelledby')).toBe(title.getAttribute('id'));
      expect(title.textContent).toBe('checkout-error.png');
      const big = must(viewer.querySelector('[data-testid="viewer-image"]'));
      expect(big.getAttribute('src')).toBe(made[0]);
      expect(big.getAttribute('alt')).toBe('checkout-error.png');
      const close = must(viewer.querySelector('[data-testid="viewer-close"]'));
      expect(close.getAttribute('aria-label')).toBe(t.closeViewer);
      expect(s.doc.activeElement).toBe(close);
      // The rest of the panel is inert while it is open.
      const panel = must(s.root.querySelector('.panel'));
      const others = panel.children.filter((c) => c !== viewer);
      expect(others.every((c) => (c as FakeElement).hasAttribute('inert'))).toBe(true);

      panel.dispatch('keydown', { key: 'Escape' });
      expect(s.root.querySelector('[data-testid="file-viewer"]')).toBeNull();
      expect(panel.hidden).toBe(false);
      expect(s.doc.activeElement).toBe(thumb);
      expect(others.some((c) => (c as FakeElement).hasAttribute('inert'))).toBe(false);
    });

    it('closing the panel closes the viewer; reopening shows the conversation', async () => {
      const s = setup();
      await s.start();
      await teamSends(s, [image()]);
      const thumb = must(s.root.querySelector('[data-testid="file-thumb"]'));
      must(thumb.querySelector('img')).dispatch('load');
      thumb.click();
      expect(s.root.querySelector('[data-testid="file-viewer"]')).not.toBeNull();
      s.widget.close();
      expect(s.root.querySelector('[data-testid="file-viewer"]')).toBeNull();
      s.widget.open();
      const panel = must(s.root.querySelector('.panel'));
      expect(panel.children.some((c) => (c as FakeElement).hasAttribute('inert'))).toBe(false);
      expect(s.root.querySelector('[data-testid="file-thumb"]')).toBe(thumb);
    });

    it('Tab and Shift+Tab stay inside the viewer', async () => {
      const s = setup();
      await s.start();
      await teamSends(s, [image()]);
      const thumb = must(s.root.querySelector('[data-testid="file-thumb"]'));
      must(thumb.querySelector('img')).dispatch('load');
      thumb.click();
      const panel = must(s.root.querySelector('.panel'));
      const download = must(s.root.querySelector('[data-testid="viewer-download"]'));
      const close = must(s.root.querySelector('[data-testid="viewer-close"]'));
      expect(panel.dispatch('keydown', { key: 'Tab' }).defaultPrevented).toBe(true);
      expect(s.doc.activeElement).toBe(download);
      download.focus();
      expect(panel.dispatch('keydown', { key: 'Tab', shiftKey: true }).defaultPrevented).toBe(true);
      expect(s.doc.activeElement).toBe(close);
      must(s.root.querySelector('[data-testid="viewer-close"]')).click();
      expect(s.root.querySelector('[data-testid="file-viewer"]')).toBeNull();
      expect(s.doc.activeElement).toBe(thumb);
    });

    it("downloads from the viewer reuse the thumbnail's URL and save under a safe name", async () => {
      const s = setup();
      await s.start();
      await teamSends(s, [image({ name: 'shot.html' })]);
      const thumb = must(s.root.querySelector('[data-testid="file-thumb"]'));
      must(thumb.querySelector('img')).dispatch('load');
      thumb.click();
      must(s.root.querySelector('[data-testid="viewer-download"]')).click();
      await flush();
      expect(s.api.reads).toHaveLength(1);
      expect(made).toHaveLength(1);
      const link = must(s.doc.clicks.find((el) => el.tagName === 'A'));
      expect(link.getAttribute('download')).toBe('shot.png');
      expect(link.getAttribute('href')).toBe(made[0]);
      expect(link.parent).toBeNull();
      // Still the thumbnail's source: not revoked by the download.
      vi.advanceTimersByTime(1_000);
      expect(revoked).toEqual([]);
    });

    it('keeps no downloaded bytes: each download fetches, its URL is revoked after a second', async () => {
      const s = setup();
      await s.start();
      await teamSends(s, [image({ contentType: 'application/pdf', previewable: false })]);
      const button = must(s.root.querySelector('[data-testid="file-download"]'));
      button.click();
      await flush();
      vi.advanceTimersByTime(1_000);
      expect(revoked).toEqual([made[0]]);
      button.click();
      await flush();
      expect(s.api.reads).toHaveLength(2);
      vi.advanceTimersByTime(1_000);
      expect(revoked).toEqual([made[0], made[1]]);
    });

    describe('with IntersectionObserver', () => {
      let observers: { cb: IntersectionObserverCallback; targets: Set<unknown> }[];
      beforeEach(() => {
        observers = [];
        class FakeObserver {
          readonly targets = new Set<unknown>();
          constructor(readonly cb: IntersectionObserverCallback) {
            observers.push(this);
          }
          observe(el: unknown) {
            this.targets.add(el);
          }
          unobserve(el: unknown) {
            this.targets.delete(el);
          }
          disconnect() {
            this.targets.clear();
          }
        }
        vi.stubGlobal('IntersectionObserver', FakeObserver);
      });
      afterEach(() => {
        vi.unstubAllGlobals();
      });
      const intersect = (target: unknown, isIntersecting = true) => {
        for (const o of observers) {
          if (o.targets.has(target)) {
            o.cb(
              [{ target, isIntersecting } as unknown as IntersectionObserverEntry],
              o as unknown as IntersectionObserver,
            );
          }
        }
      };

      it('fetches a thumbnail only when it comes near the view, once', async () => {
        const s = setup();
        await s.start();
        const m = await teamSends(s, [image(), image({ id: 'e'.repeat(24) })]);
        expect(s.api.reads).toEqual([]);
        const [first, second] = s.root.querySelectorAll('[data-testid="file-card"]');
        intersect(first, false);
        expect(s.api.reads).toEqual([]);
        intersect(first);
        await flush();
        expect(s.api.reads).toEqual([`${m.id}/${'a'.repeat(24)}/inline`]);
        intersect(first);
        await flush();
        expect(s.api.reads).toHaveLength(1);
        intersect(second);
        await flush();
        expect(s.api.reads).toEqual([
          `${m.id}/${'a'.repeat(24)}/inline`,
          `${m.id}/${'e'.repeat(24)}/inline`,
        ]);
      });

      it('a thumbnail never loaded fetches nothing after the conversation is cleared', async () => {
        const s = setup();
        await s.start();
        await teamSends(s, [image()]);
        const card = must(s.root.querySelector('[data-testid="file-card"]'));
        s.api.conversation = null;
        s.api.messages = [];
        s.widget.reset();
        await flush();
        intersect(card);
        await flush();
        expect(s.api.reads).toEqual([]);
      });
    });

    it('a PDF is a chip with a download that fetches it as an attachment', async () => {
      const s = setup();
      await s.start();
      const m = await teamSends(s, [
        image({
          id: 'b'.repeat(24),
          name: 'invoice',
          contentType: 'application/pdf',
          previewable: false,
          size: 40_960,
        }),
      ]);
      expect(s.api.reads).toEqual([]);
      const chip = must(s.root.querySelector('[data-testid="file-chip"]'));
      expect(chip.textContent).toContain('invoice');
      expect(chip.textContent).toContain('PDF · 40 KB');
      expect(chip.querySelector('.file-name')?.getAttribute('title')).toBe('invoice');
      const button = must(chip.querySelector('[data-testid="file-download"]'));
      expect(button.getAttribute('aria-label')).toBe('Download invoice');
      button.click();
      await flush();
      expect(s.api.reads).toEqual([`${m.id}/${'b'.repeat(24)}/attachment`]);
      expect(s.doc.clicks.find((el) => el.tagName === 'A')?.getAttribute('download')).toBe(
        'invoice.pdf',
      );
    });

    it('a failed download says so and can be tried again', async () => {
      const s = setup();
      await s.start();
      s.api.attachmentImpl = () =>
        Promise.reject(new ApiError(429, 'RATE_LIMITED', undefined, 'slow'));
      await teamSends(s, [image({ contentType: 'application/pdf', previewable: false })]);
      const button = must(s.root.querySelector('[data-testid="file-download"]'));
      button.click();
      await flush();
      expect(s.ui.status().textContent).toBe(t.downloadFailed);
      expect(button.disabled).toBe(false);
    });

    it('a preview that cannot be fetched falls back to the chip', async () => {
      const s = setup();
      await s.start();
      s.api.attachmentImpl = () =>
        Promise.reject(new ApiError(404, 'NOT_FOUND', undefined, 'gone'));
      await teamSends(s, [image()]);
      expect(s.root.querySelector('[data-testid="file-card"]')).toBeNull();
      expect(s.root.querySelector('[data-testid="file-chip"]')?.textContent).toContain(
        'checkout-error.png',
      );
    });

    it('a preview the browser cannot show (host CSP without blob:) falls back to the chip', async () => {
      const s = setup();
      await s.start();
      await teamSends(s, [image()]);
      must(s.root.querySelector('[data-testid="file-thumb-img"]')).dispatch('error');
      expect(s.root.querySelector('[data-testid="file-card"]')).toBeNull();
      const chip = must(s.root.querySelector('[data-testid="file-chip"]'));
      expect(chip.querySelector('[data-testid="file-download"]')).not.toBeNull();
    });

    it('a file kept as metadata only is listed without a download', async () => {
      const s = setup();
      await s.start();
      await teamSends(s, [image({ id: null, previewable: false })]);
      const chip = must(s.root.querySelector('[data-testid="file-chip"]'));
      expect(chip.textContent).toContain(t.fileUnavailable);
      expect(chip.querySelector('button')).toBeNull();
      expect(s.api.reads).toEqual([]);
    });

    it('an API from before file display ({ name, size } only) gives metadata-only chips, no crash', async () => {
      const s = setup();
      await s.start();
      const old = [{ name: 'shot.png', size: 2_048 }] as unknown as WidgetMessage['attachments'];
      await teamSends(s, old, 'see the screenshot');
      const chip = must(s.root.querySelector('[data-testid="file-chip"]'));
      expect(chip.textContent).toContain('shot.png');
      expect(chip.textContent).toContain(t.fileUnavailable);
      expect(chip.querySelector('button')).toBeNull();
      expect(s.api.reads).toEqual([]);
      expect(must(s.root.querySelectorAll('.msg.agent').at(-1)).textContent).toContain(
        'see the screenshot',
      );
      // A message from an API that sent no file list at all still renders its text.
      await teamSends(s, undefined as unknown as WidgetMessage['attachments'], 'no files field');
      expect(must(s.root.querySelectorAll('.msg.agent').at(-1)).textContent).toContain(
        'no files field',
      );
    });

    it('keeps a caption, and hides the old automatic "Attached <name>" caption', async () => {
      const s = setup();
      await s.start();
      await teamSends(s, [image()], 'Here is the screen');
      const captioned = must(s.root.querySelectorAll('.msg.agent').at(-1));
      expect(captioned.textContent).toContain('Here is the screen');
      expect(captioned.className).not.toContain('files-only');
      await teamSends(s, [image()], 'Attached checkout-error.png');
      const legacy = must(s.root.querySelectorAll('.msg.agent').at(-1));
      expect(legacy.textContent).not.toContain('Attached checkout-error.png');
      expect(legacy.className).toContain('files-only');
    });

    it('reset revokes every blob: URL, closes the viewer and ignores late fetches', async () => {
      const s = setup();
      await s.start();
      await teamSends(s, [image()]);
      const thumb = must(s.root.querySelector('[data-testid="file-thumb"]'));
      must(thumb.querySelector('img')).dispatch('load');
      thumb.click();
      let finish: (b: Blob) => void = () => undefined;
      s.api.attachmentImpl = () => new Promise<Blob>((resolve) => (finish = resolve));
      await teamSends(s, [image({ id: 'c'.repeat(24) })]);
      // Signed out on the host page: the next session has no conversation.
      s.api.conversation = null;
      s.api.messages = [];
      s.widget.reset();
      await flush();
      expect(revoked).toEqual([made[0]]);
      expect(s.root.querySelector('[data-testid="file-viewer"]')).toBeNull();
      finish(new Blob(['late']));
      await flush();
      expect(made).toHaveLength(1);
    });
  });
});

describe('ChatWidget focus after actions', () => {
  it('never re-focuses an old system line when the action produced none', async () => {
    const { api, ui, doc, start } = setup();
    await start();
    api.messages.push(message({ author: 'system', kind: 'intro', text: 'Asha here.' }));
    api.frame('message');
    await flush();
    const intro = ui.systemLines().at(-1);
    api.failMessagesAfter = true;
    ui.talk().click();
    await flush();
    expect(api.calls.requestHuman).toBe(1);
    expect(doc.activeElement).not.toBe(intro);
    expect(doc.activeElement).toBe(ui.composer);
  });

  it('focuses the handover line the action produced', async () => {
    const { api, ui, doc, start } = setup();
    await start();
    ui.talk().click();
    await flush();
    expect(api.calls.requestHuman).toBe(1);
    const line = ui.systemLines().at(-1);
    expect(line?.getAttribute('data-kind')).toBe('handover');
    expect(doc.activeElement).toBe(line);
  });
});
