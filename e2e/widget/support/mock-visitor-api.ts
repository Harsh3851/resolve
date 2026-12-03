import type { Page, Route } from '@playwright/test';
import type { WidgetConversation, WidgetMessage, WidgetPublicConfig } from '@resolve/shared';
import { type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/*
 * A contract-shaped stand-in for the public widget API (packages/shared/src/api/widget.ts),
 * served through Playwright routing on an origin nothing listens on. It drives the widget's
 * AI-first chat UI through states and failures that are hard to produce with a live model:
 * slow answers, 409/500 on feedback and handover, the follow-up email change limit, typing
 * frames and a mode change pushed over the stream. The real API flow is in widget-ai-live.
 *
 * The stream is real: a local SSE server keeps each connection open like the API does, sends
 * `ready`, and the mock pushes `message` and `conversation` frames when its state changes, so
 * answers reach the widget through the message-frame catch-up (and can overtake a POST
 * response), not only through a reconnect.
 */

export const MOCK_API = 'http://127.0.0.1:4699';
/** A syntactically valid publishable key (the demo page and the widget check the shape). */
export const MOCK_KEY = 'rs_pk_01JDZ8Q6V3C2M4X7Y9B0N1P2R3_q3ZbV9k2T1nX0aPpLmR4sQ';

/** `then` runs when the failure is served (e.g. what changed on the server meanwhile). */
export type Failure = { status: number; reason?: string; then?: () => void } | null;

export interface MockState {
  config: WidgetPublicConfig;
  conversation: WidgetConversation | null;
  messages: WidgetMessage[];
  /** What the AI does with the next visitor message. */
  next: 'answer' | 'sensitive' | 'silent';
  /** Failures to return once for these routes (then cleared). */
  fail: { feedback: Failure; handover: Failure; followUp: Failure };
  calls: { method: string; path: string; body: unknown }[];
  /** Pushes a frame to every open stream connection (set by mockVisitorApi). */
  push: (event: string, data?: unknown) => void;
}

/** A local SSE endpoint that keeps connections open until the page or the test closes them. */
export interface LiveStream {
  readonly url: string;
  /** Open connections right now. */
  readonly open: () => number;
  push(event: string, data?: unknown): void;
  close(): Promise<void>;
}

export async function liveStream(): Promise<LiveStream> {
  const clients = new Set<ServerResponse>();
  const server = createServer((req, res) => {
    const origin = req.headers.origin ?? '*';
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': origin,
      Vary: 'Origin',
    });
    res.write('event: ready\ndata: {}\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}/stream`,
    open: () => clients.size,
    push(event, data = {}) {
      for (const res of clients) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    close() {
      for (const res of clients) res.end();
      clients.clear();
      return new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

let seq = 0x100;
const oid = () => (seq++).toString(16).padStart(24, '0');
const now = () => new Date().toISOString();

export function initialState(over: Partial<MockState> = {}): MockState {
  return {
    config: {
      title: 'Acme help',
      greeting: 'Hi! Ask us anything.',
      accentColor: '#0f766e',
      position: 'right',
      locale: 'en',
      kbSuggestions: false,
      identityMode: 'off',
      ai: { enabled: true, assistantName: 'Asha' },
    },
    conversation: null,
    messages: [],
    next: 'answer',
    fail: { feedback: null, handover: null, followUp: null },
    calls: [],
    push: () => undefined,
    ...over,
  };
}

const system = (kind: WidgetMessage['kind'], text: string): WidgetMessage => ({
  id: oid(),
  author: 'system',
  kind,
  text,
  attachments: [],
  createdAt: now(),
});

export const COPY = {
  intro:
    "You're chatting with Asha, an AI assistant. It answers from Acme help's help articles and can make mistakes. Ask for a person any time.",
  answer:
    'You can reset your password from **Settings > Security**. The reset link is valid for 30 minutes.',
  handover:
    "I'm connecting you with our support team. They can see this conversation, so you won't need to repeat yourself.",
  resolved:
    "Glad that helped. We've marked this chat as resolved. Send a message any time if you need more help.",
  takeover: 'A member of our support team has joined.',
};

/** Adds a message and announces it on the stream, like the API's `message` frame. */
export function deliver(state: MockState, message: WidgetMessage): void {
  state.messages.push(message);
  state.push('message', { id: message.id, author: message.author });
}

/** Announces a status or mode change, like the API's `conversation` frame. */
export function announceConversation(state: MockState): void {
  if (!state.conversation) return;
  state.push('conversation', { status: state.conversation.status, mode: state.conversation.mode });
}

/** Hands the conversation to a person (sticky) with a system line, like the API does. */
export function handOver(state: MockState, reason: WidgetConversation['handoverReason']): void {
  if (!state.conversation) return;
  for (const m of state.messages) delete m.askFeedback;
  state.conversation = { ...state.conversation, mode: 'human', handoverReason: reason };
  deliver(state, system('handover', COPY.handover));
  announceConversation(state);
}

/** A teammate takes over in the dashboard (takeover line, human mode). */
export function takeOver(state: MockState): void {
  if (!state.conversation) return;
  for (const m of state.messages) delete m.askFeedback;
  state.conversation = { ...state.conversation, mode: 'human', handoverReason: 'agent_takeover' };
  deliver(state, system('takeover', COPY.takeover));
  announceConversation(state);
}

/** An agent reply arrives (as after a take-over in the dashboard). */
export function agentReply(state: MockState, text: string): void {
  deliver(state, { id: oid(), author: 'agent', text, attachments: [], createdAt: now() });
}

function aiTurn(state: MockState): void {
  if (state.conversation?.mode !== 'ai') return;
  if (state.next === 'silent') return;
  if (state.next === 'sensitive') {
    handOver(state, 'sensitive_topic');
    return;
  }
  for (const m of state.messages) delete m.askFeedback;
  if (!state.messages.some((m) => m.kind === 'intro')) deliver(state, system('intro', COPY.intro));
  deliver(state, {
    id: oid(),
    author: 'ai',
    text: COPY.answer,
    attachments: [],
    createdAt: now(),
    citations: [{ documentId: 'doc-reset', title: 'Resetting your password', anchor: null }],
    askFeedback: true,
  });
}

function cors(route: Route, origin: string | undefined) {
  return {
    'Access-Control-Allow-Origin': origin ?? '*',
    'Access-Control-Allow-Headers': 'authorization, content-type, accept',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
    ...(route.request().method() === 'OPTIONS' ? {} : { 'Cache-Control': 'no-store' }),
  };
}

function errorBody(f: NonNullable<Failure>) {
  return {
    error: {
      code: f.status === 409 ? 'CONFLICT' : f.status === 429 ? 'RATE_LIMITED' : 'INTERNAL',
      ...(f.reason ? { reason: f.reason } : {}),
      message: 'mock failure',
    },
  };
}

/**
 * Routes every widget call of `page` to the in-memory state; the stream goes to a live SSE
 * server that closes with the page. Returns it so a test can push frames itself.
 */
export async function mockVisitorApi(page: Page, state: MockState): Promise<LiveStream> {
  const live = await liveStream();
  state.push = (event, data) => {
    live.push(event, data);
  };
  page.once('close', () => void live.close());
  await page.route(`${MOCK_API}/**`, async (route) => {
    const req = route.request();
    const origin = req.headers()['origin'];
    const headers = cors(route, origin);
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const url = new URL(req.url());
    const path = url.pathname.replace('/api/v1', '');
    let body: unknown = null;
    try {
      body = req.postDataJSON() as unknown;
    } catch {
      body = null;
    }
    state.calls.push({ method: req.method(), path, body });
    const json = (status: number, data: unknown) =>
      route.fulfill({
        status,
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
    const failOnce = (key: keyof MockState['fail']) => {
      const f = state.fail[key];
      state.fail[key] = null;
      f?.then?.();
      return f;
    };

    if (path === '/widget/config') return json(200, state.config);
    if (path === '/widget/sessions' || path === '/widget/sessions/refresh')
      return json(201, {
        token: 'mock-visitor-token',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        visitorId: 'visitor-1',
        identity: { email: null, verified: false },
      });
    if (path === '/widget/conversation')
      return json(200, { conversation: state.conversation, messages: state.messages });
    if (path === '/widget/messages' && req.method() === 'GET') {
      const after = url.searchParams.get('after');
      const i = after ? state.messages.findIndex((m) => m.id === after) : -1;
      return json(200, { messages: state.messages.slice(i + 1) });
    }
    if (path === '/widget/messages' && req.method() === 'POST') {
      const text = (body as { text: string }).text;
      state.conversation ??= {
        id: oid(),
        status: 'open',
        createdAt: now(),
        mode: state.config.ai.enabled ? 'ai' : 'human',
        handoverReason: null,
        followUpEmail: null,
        followUpEmailChangesLeft: 3,
      };
      const message: WidgetMessage = {
        id: oid(),
        author: 'visitor',
        text,
        attachments: [],
        createdAt: now(),
      };
      deliver(state, message);
      const conversation = state.conversation;
      // The answer follows asynchronously (the next stream frame delivers it).
      aiTurn(state);
      return json(201, { conversation, message });
    }
    if (path === '/widget/feedback') {
      const f = failOnce('feedback');
      if (f) return json(f.status, errorBody(f));
      const { messageId, helpful } = body as { messageId: string; helpful: boolean };
      const target = state.messages.find((m) => m.id === messageId);
      if (!state.conversation || !target?.askFeedback)
        return json(409, errorBody({ status: 409, reason: 'FEEDBACK_NOT_ALLOWED' }));
      delete target.askFeedback;
      if (helpful) {
        state.conversation = { ...state.conversation, status: 'resolved' };
        deliver(state, system('resolved', COPY.resolved));
        announceConversation(state);
      } else handOver(state, 'not_resolved');
      return json(200, { conversation: state.conversation });
    }
    if (path === '/widget/handover') {
      const f = failOnce('handover');
      if (f) return json(f.status, errorBody(f));
      if (state.conversation?.mode === 'ai') handOver(state, 'customer_requested');
      return json(200, { conversation: state.conversation });
    }
    if (path === '/widget/follow-up-email') {
      const f = failOnce('followUp');
      if (f) return json(f.status, errorBody(f));
      if (!state.conversation || state.conversation.followUpEmailChangesLeft === 0)
        return json(409, errorBody({ status: 409, reason: 'AI_CHAT_STATE' }));
      state.conversation = {
        ...state.conversation,
        followUpEmail: (body as { email: string }).email.toLowerCase(),
        followUpEmailChangesLeft: state.conversation.followUpEmailChangesLeft - 1,
      };
      return json(200, { conversation: state.conversation });
    }
    if (path.startsWith('/widget/kb/articles/'))
      return json(200, {
        documentId: 'doc-reset',
        title: 'Resetting your password',
        body: 'Open **Settings**, choose **Security** and select *Reset password*.',
      });
    if (path === '/widget/typing') return route.fulfill({ status: 204, headers });
    if (path === '/widget/stream') return route.continue({ url: live.url });
    return json(404, { error: { code: 'NOT_FOUND', message: 'mock: no route' } });
  });
  return live;
}
