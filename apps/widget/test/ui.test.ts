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
  ) => Promise<{ conversation: WidgetConversation; message: WidgetMessage }> = (_f, name, text) => {
    const m = message({
      author: 'visitor',
      text: text || `Attached ${name}`,
      attachments: [{ name, size: 100 }],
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

describe('ChatWidget file send', () => {
  const png = { name: 'error.png', size: 2_000, type: 'image/png' };

  it('sends the file with the composer text as its caption; the chat is with the team', async () => {
    const { api, ui, root, start, pickFile } = setup();
    await start();
    ui.composer.value = 'This is what I see';
    await pickFile(png);
    expect(api.calls.sendFile).toBe(1);
    expect(api.messages.at(-1)).toMatchObject({
      text: 'This is what I see',
      attachments: [{ name: 'error.png' }],
    });
    expect(ui.status().textContent).toBe('');
    expect(ui.composer.value).toBe('');
    expect(root.textContent).toContain('error.png');
    expect(ui.subtitle().textContent).not.toContain('Asha');
  });

  it('refuses a wrong type or an oversized file before sending', async () => {
    const { api, ui, start, pickFile } = setup();
    await start();
    await pickFile({ name: 'a.gif', size: 100, type: 'image/gif' });
    expect(ui.status().textContent).toBe(t.fileType);
    await pickFile({ ...png, size: 3 * 1024 * 1024 });
    expect(ui.status().textContent).toBe(t.fileTooLarge);
    expect(api.calls.sendFile).toBe(0);
  });

  it('AI_CHAT_STATE: catches up and sends the file once more, with no error shown', async () => {
    const { api, ui, start, pickFile } = setup();
    await start();
    const original = api.sendFileImpl;
    let refusals = 1;
    api.sendFileImpl = (file, name, text) => {
      if (refusals-- > 0)
        return Promise.reject(new ApiError(409, 'CONFLICT', 'AI_CHAT_STATE', 'changed'));
      return original(file, name, text);
    };
    ui.composer.value = 'caption';
    await pickFile(png);
    expect(api.calls.sendFile).toBe(2);
    expect(ui.status().textContent).toBe('');
    expect(ui.composer.value).toBe('');
    expect(api.messages.at(-1)?.attachments).toEqual([{ name: 'error.png', size: 100 }]);
  });

  it('shows the file error and keeps the caption when the catch-up fails', async () => {
    const { api, ui, start, pickFile } = setup();
    await start();
    api.sendFileImpl = () =>
      Promise.reject(new ApiError(409, 'CONFLICT', 'AI_CHAT_STATE', 'changed'));
    api.failConversation = true;
    ui.composer.value = 'caption';
    await pickFile(png);
    expect(api.calls.sendFile).toBe(1);
    expect(ui.status().textContent).toBe(t.failed);
    expect(ui.composer.value).toBe('caption');
  });

  it('a second refusal after the catch-up is shown, not retried again', async () => {
    const { api, ui, start, pickFile } = setup();
    await start();
    api.sendFileImpl = () =>
      Promise.reject(new ApiError(409, 'CONFLICT', 'AI_CHAT_STATE', 'changed'));
    await pickFile(png);
    expect(api.calls.sendFile).toBe(2);
    expect(ui.status().textContent).toBe(t.failed);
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
