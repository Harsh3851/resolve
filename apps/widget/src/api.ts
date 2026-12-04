import type {
  WidgetActionResponse,
  WidgetArticleSuggestion,
  WidgetConversation,
  WidgetConversationResponse,
  WidgetMessage,
  WidgetPublicConfig,
  WidgetSessionResponse,
} from '@resolve/shared';
import { conversationWithDefaults, withAiDefaults } from './ai.js';
import { createSseParser, type SseFrame } from './sse.js';

/*
 * Transport for the public widget API (cross-origin, no cookies). The visitor token lives in
 * memory and in sessionStorage for this tab and origin only; it is rotated before it expires
 * and after a 401, and a session that cannot be refreshed is replaced by a new one.
 */

export interface Identity {
  email: string;
  name?: string | undefined;
  signature: string;
  /** Unix seconds; the signature then covers `email + "|" + expires` (recommended). */
  expires?: number | undefined;
}

/**
 * Which identity a stored session belongs to: the signed-in email (or `anonymous`). Not the
 * signature: hosts re-sign (expiring signatures) on every page view, and the same person must
 * keep their conversation across navigations (final check FC7-M1).
 */
export function identityKey(identity: Identity | undefined): string {
  return identity ? `id:${identity.email}` : 'anonymous';
}

/** An expiring signature that has already expired is no identity at all. */
export function freshIdentity(
  identity: Identity | undefined,
  nowMs = Date.now(),
): Identity | undefined {
  if (identity?.expires !== undefined && identity.expires * 1000 <= nowMs) return undefined;
  return identity;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly reason: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

interface StoredSession {
  token: string;
  expiresAt: string;
  /** identityKey() of the identity the session was created with (shared devices, review M1). */
  identity: string;
}

const REFRESH_BEFORE_MS = 10 * 60_000;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

async function parseError(res: Response): Promise<ApiError> {
  let code = 'HTTP_ERROR';
  let reason: string | undefined;
  let message = `HTTP ${res.status}`;
  try {
    const body: unknown = await res.json();
    if (isObject(body) && isObject(body['error'])) {
      const e = body['error'];
      if (typeof e['code'] === 'string') code = e['code'];
      if (typeof e['reason'] === 'string') reason = e['reason'];
      if (typeof e['message'] === 'string') message = e['message'];
    }
  } catch {
    // not JSON
  }
  return new ApiError(res.status, code, reason, message);
}

export class WidgetApi {
  private session: StoredSession | null = null;
  private pendingSession: Promise<StoredSession> | null = null;
  private identity: Identity | undefined;
  private visitorName: string | undefined;
  /** Called when the session had to be replaced (the old conversation is no longer visible). */
  onSessionReset: () => void = () => undefined;

  constructor(
    private readonly base: string,
    private readonly key: string,
    private readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
  ) {
    this.session = this.load();
  }

  private get storageKey(): string {
    return `resolve-widget:${this.key}`;
  }

  private load(): StoredSession | null {
    try {
      const raw = this.storage?.getItem(this.storageKey);
      if (!raw) return null;
      const v: unknown = JSON.parse(raw);
      if (
        isObject(v) &&
        typeof v['token'] === 'string' &&
        typeof v['expiresAt'] === 'string' &&
        typeof v['identity'] === 'string'
      ) {
        return { token: v['token'], expiresAt: v['expiresAt'], identity: v['identity'] };
      }
    } catch {
      // storage blocked or corrupt: start without a session
    }
    return null;
  }

  private save(s: StoredSession | null): void {
    this.session = s;
    try {
      if (s) this.storage?.setItem(this.storageKey, JSON.stringify(s));
      else this.storage?.removeItem(this.storageKey);
    } catch {
      // storage blocked: memory only
    }
  }

  get hasSession(): boolean {
    return this.session !== null;
  }

  /**
   * Sets the host page's signed-in identity. A stored or running session that belongs to another
   * identity (someone else signed in on this device, or signed out) is discarded, so nobody sees
   * the previous person's conversation (review M1). Returns true when a session was discarded.
   */
  setIdentity(raw: Identity | undefined): boolean {
    const identity = freshIdentity(raw);
    this.identity = identity;
    if (this.session && this.session.identity !== identityKey(identity)) {
      this.save(null);
      return true;
    }
    return false;
  }

  /** Forgets the current session (the next call starts a new one, with the current identity). */
  dropSession(): void {
    this.save(null);
  }

  private async fetchJson(
    method: 'GET' | 'POST',
    path: string,
    init: { body?: unknown; token?: string; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    const form = init.body instanceof FormData ? init.body : null;
    // A form sets its own multipart boundary; anything else is JSON.
    if (init.body !== undefined && !form) headers['Content-Type'] = 'application/json';
    if (init.token) headers['Authorization'] = `Bearer ${init.token}`;
    const res = await fetch(`${this.base}/api/v1${path}`, {
      method,
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      headers,
      ...(form
        ? { body: form }
        : init.body !== undefined
          ? { body: JSON.stringify(init.body) }
          : {}),
      ...(init.signal ? { signal: init.signal } : {}),
    });
    if (!res.ok) throw await parseError(res);
    if (res.status === 204) return null;
    return res.json();
  }

  async config(): Promise<WidgetPublicConfig> {
    return withAiDefaults(
      (await this.fetchJson(
        'GET',
        `/widget/config?key=${encodeURIComponent(this.key)}`,
      )) as WidgetPublicConfig,
    );
  }

  private async createSession(previousToken?: string): Promise<StoredSession> {
    const body: Record<string, unknown> = { key: this.key };
    if (this.visitorName) body['name'] = this.visitorName;
    const identity = freshIdentity(this.identity);
    if (identity) body['identity'] = identity;
    // A returning visitor keeps priority while the workspace is in slow mode (FC7-M2).
    if (previousToken) body['previousToken'] = previousToken;
    const res = (await this.fetchJson('POST', '/widget/sessions', {
      body,
    })) as WidgetSessionResponse;
    const s = { token: res.token, expiresAt: res.expiresAt, identity: identityKey(this.identity) };
    this.save(s);
    return s;
  }

  private async refresh(current: StoredSession): Promise<StoredSession> {
    try {
      const res = (await this.fetchJson('POST', '/widget/sessions/refresh', {
        token: current.token,
      })) as WidgetSessionResponse;
      const s = { token: res.token, expiresAt: res.expiresAt, identity: current.identity };
      this.save(s);
      return s;
    } catch (err) {
      // Expired beyond the grace period, rotated key, or tampered storage: start over.
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        this.save(null);
        const fresh = await this.createSession(current.token);
        this.onSessionReset();
        return fresh;
      }
      throw err;
    }
  }

  /** A usable token: creates the session lazily and rotates it before it expires. */
  async token(force = false): Promise<string> {
    this.pendingSession ??= (async () => {
      const s = this.session;
      if (!s) return this.createSession();
      const left = Date.parse(s.expiresAt) - Date.now();
      if (force || !(left > REFRESH_BEFORE_MS)) return this.refresh(s);
      return s;
    })().finally(() => {
      this.pendingSession = null;
    });
    return (await this.pendingSession).token;
  }

  /** Visitor-authenticated call; one retry with a rotated token after a 401. */
  private async visitor(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    const first = await this.token();
    try {
      return await this.fetchJson(method, path, { body, token: first });
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 401) throw err;
      const second = await this.token(true);
      return this.fetchJson(method, path, { body, token: second });
    }
  }

  async conversation(): Promise<WidgetConversationResponse> {
    const res = (await this.visitor('GET', '/widget/conversation')) as WidgetConversationResponse;
    return res.conversation
      ? { ...res, conversation: conversationWithDefaults(res.conversation) }
      : res;
  }

  async messagesAfter(after: string | null): Promise<WidgetMessage[]> {
    const q = after ? `?after=${encodeURIComponent(after)}` : '';
    const res = (await this.visitor('GET', `/widget/messages${q}`)) as {
      messages: WidgetMessage[];
    };
    return res.messages;
  }

  async send(text: string): Promise<{ conversation: WidgetConversation; message: WidgetMessage }> {
    const res = (await this.visitor('POST', '/widget/messages', { text })) as {
      conversation: WidgetConversation;
      message: WidgetMessage;
    };
    return { ...res, conversation: conversationWithDefaults(res.conversation) };
  }

  private async action(path: string, body: unknown): Promise<WidgetActionResponse> {
    const res = (await this.visitor('POST', path, body)) as WidgetActionResponse;
    return { conversation: conversationWithDefaults(res.conversation) };
  }

  /** "Did this answer your question?" on the latest AI answer (409 FEEDBACK_NOT_ALLOWED). */
  async feedback(messageId: string, helpful: boolean): Promise<WidgetActionResponse> {
    return this.action('/widget/feedback', { messageId, helpful });
  }

  /** "Talk to a person": the AI stops and the support team gets the conversation. */
  async requestHuman(): Promise<WidgetActionResponse> {
    return this.action('/widget/handover', {});
  }

  /** Optional follow-up email after an AI handover (anonymous visitors, limited changes). */
  async followUpEmail(email: string): Promise<WidgetActionResponse> {
    return this.action('/widget/follow-up-email', { email });
  }

  /** Sends one file (PNG, JPEG, WebP or PDF, at most 2 MB) with an optional caption. */
  async sendFile(
    file: Blob,
    name: string,
    text: string,
  ): Promise<{ conversation: WidgetConversation; message: WidgetMessage }> {
    const form = () => {
      const f = new FormData();
      if (text) f.append('text', text);
      f.append('file', file, name);
      return f;
    };
    const first = await this.token();
    try {
      return (await this.fetchJson('POST', '/widget/attachments', {
        body: form(),
        token: first,
      })) as { conversation: WidgetConversation; message: WidgetMessage };
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 401) throw err;
      const second = await this.token(true);
      return (await this.fetchJson('POST', '/widget/attachments', {
        body: form(),
        token: second,
      })) as { conversation: WidgetConversation; message: WidgetMessage };
    }
  }

  /**
   * The bytes of one file of the visitor's own conversation (ADR-0023), for a thumbnail, the
   * viewer or a download. A blob, never a URL: the route needs the bearer token, which a plain
   * <img src> or <a href> cannot send. One retry with a rotated token after a 401.
   */
  async attachment(
    messageId: string,
    attachmentId: string,
    disposition: 'inline' | 'attachment',
  ): Promise<Blob> {
    const url =
      `${this.base}/api/v1/widget/messages/${encodeURIComponent(messageId)}` +
      `/attachments/${encodeURIComponent(attachmentId)}?disposition=${disposition}`;
    const get = (token: string) =>
      fetch(url, {
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` },
      });
    let res = await get(await this.token());
    if (res.status === 401) res = await get(await this.token(true));
    if (!res.ok) throw await parseError(res);
    return res.blob();
  }

  async typing(): Promise<void> {
    await this.visitor('POST', '/widget/typing');
  }

  async suggest(q: string): Promise<WidgetArticleSuggestion[]> {
    const res = (await this.visitor('GET', `/widget/kb/suggest?q=${encodeURIComponent(q)}`)) as {
      suggestions: WidgetArticleSuggestion[];
    };
    return res.suggestions;
  }

  async article(documentId: string): Promise<{ title: string; body: string }> {
    return (await this.visitor('GET', `/widget/kb/articles/${encodeURIComponent(documentId)}`)) as {
      title: string;
      body: string;
    };
  }

  /**
   * Opens the visitor's event stream and delivers frames until it ends or `signal` aborts.
   * Resolves when the server closes the stream; rejects on HTTP or network errors.
   */
  async stream(onFrame: (frame: SseFrame) => void, signal: AbortSignal): Promise<void> {
    let token = await this.token();
    let res = await fetch(`${this.base}/api/v1/widget/stream`, {
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      headers: { Accept: 'text/event-stream', Authorization: `Bearer ${token}` },
      signal,
    });
    if (res.status === 401) {
      token = await this.token(true);
      res = await fetch(`${this.base}/api/v1/widget/stream`, {
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
        headers: { Accept: 'text/event-stream', Authorization: `Bearer ${token}` },
        signal,
      });
    }
    if (!res.ok || !res.body) throw await parseError(res);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    const push = createSseParser(onFrame);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      push(value);
    }
  }

  setVisitorName(name: string | undefined): void {
    this.visitorName = name;
  }
}
