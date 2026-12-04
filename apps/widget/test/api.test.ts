import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, identityKey, WidgetApi } from '../src/api.js';

const KEY = 'rs_pk_01JDZ8Q6V3C2M4X7Y9B0N1P2R3_q3ZbV9k2T1nX0aPpLmR4sQ';

function memoryStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    map: m,
  };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const session = (token: string, minutes: number) => ({
  token,
  expiresAt: new Date(Date.now() + minutes * 60_000).toISOString(),
  visitorId: 'v',
  identity: { email: null, verified: false },
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('widget transport', () => {
  it('creates the session lazily, sends no cookies and stores the token per key', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith('/widget/sessions')) return Promise.resolve(json(201, session('t1', 60)));
      return Promise.resolve(json(200, { conversation: null, messages: [] }));
    });
    const storage = memoryStorage();
    const api = new WidgetApi('https://api.example', KEY, storage);
    await api.conversation();
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.example/api/v1/widget/sessions',
      'https://api.example/api/v1/widget/conversation',
    ]);
    for (const c of calls) {
      expect(c.init.credentials).toBe('omit');
      expect(c.init.mode).toBe('cors');
    }
    expect((calls[1]?.init.headers as Record<string, string>)['Authorization']).toBe('Bearer t1');
    expect(JSON.parse(storage.map.get(`resolve-widget:${KEY}`) ?? '{}')).toMatchObject({
      token: 't1',
    });
  });

  it('rotates a token close to expiry and retries once after a 401', async () => {
    const seen: string[] = [];
    let refreshes = 0;
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      const auth = (init.headers as Record<string, string>)['Authorization'] ?? '';
      seen.push(`${url.split('/v1')[1] ?? ''} ${auth}`);
      if (url.endsWith('/sessions/refresh')) {
        refreshes++;
        return Promise.resolve(json(200, session(`r${String(refreshes)}`, 60)));
      }
      if (auth === 'Bearer r1')
        return Promise.resolve(json(401, { error: { code: 'UNAUTHENTICATED', message: 'x' } }));
      return Promise.resolve(json(200, { messages: [] }));
    });
    const storage = memoryStorage();
    storage.setItem(
      `resolve-widget:${KEY}`,
      JSON.stringify({ ...session('old', 5), identity: 'anonymous' }),
    );
    const api = new WidgetApi('https://api.example', KEY, storage);
    await api.messagesAfter(null);
    expect(seen).toEqual([
      '/widget/sessions/refresh Bearer old',
      '/widget/messages Bearer r1',
      '/widget/sessions/refresh Bearer r1',
      '/widget/messages Bearer r2',
    ]);
  });

  it('starts a new session when the refresh is refused, and reports the reset', async () => {
    vi.stubGlobal('fetch', (url: string) => {
      if (url.endsWith('/sessions/refresh'))
        return Promise.resolve(json(401, { error: { code: 'UNAUTHENTICATED', message: 'x' } }));
      if (url.endsWith('/widget/sessions')) return Promise.resolve(json(201, session('new', 60)));
      return Promise.resolve(json(200, { messages: [] }));
    });
    const storage = memoryStorage();
    storage.setItem(
      `resolve-widget:${KEY}`,
      JSON.stringify({ ...session('old', 1), identity: 'anonymous' }),
    );
    const api = new WidgetApi('https://api.example', KEY, storage);
    let resets = 0;
    api.onSessionReset = () => {
      resets++;
    };
    expect(await api.token()).toBe('new');
    expect(resets).toBe(1);
  });

  it('maps the error envelope', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        json(403, { error: { code: 'FORBIDDEN', reason: 'WIDGET_DISABLED', message: 'off' } }),
      ),
    );
    const api = new WidgetApi('https://api.example', KEY, null);
    await expect(api.config()).rejects.toMatchObject({ status: 403, reason: 'WIDGET_DISABLED' });
    await expect(api.config()).rejects.toBeInstanceOf(ApiError);
  });

  it('never restores a session that belongs to another identity (shared devices, review M1)', () => {
    const storage = memoryStorage();
    const a = { email: 'a@shop.example', signature: 'a'.repeat(64) };
    const stored = { ...session('tA', 60), identity: identityKey(a) };
    storage.setItem(`resolve-widget:${KEY}`, JSON.stringify(stored));
    // Same signed-in user: the session is kept, also when the host re-signed with a new expiry
    // on this page view (final check FC7-M1).
    const same = new WidgetApi('https://api.example', KEY, storage);
    expect(same.setIdentity(a)).toBe(false);
    expect(same.hasSession).toBe(true);
    const resigned = {
      ...a,
      signature: 'c'.repeat(64),
      expires: Math.floor(Date.now() / 1000) + 3_600,
    };
    expect(same.setIdentity(resigned)).toBe(false);
    expect(same.hasSession).toBe(true);
    // An expired signature is no identity: the verified session is not reused under it.
    const expired = { ...a, expires: Math.floor(Date.now() / 1000) - 10 };
    expect(same.setIdentity(expired)).toBe(true);
    expect(same.hasSession).toBe(false);
    storage.setItem(`resolve-widget:${KEY}`, JSON.stringify(stored));
    // Another user signed in, or the user signed out: the stored session is discarded.
    for (const next of [{ email: 'b@shop.example', signature: 'b'.repeat(64) }, undefined]) {
      storage.setItem(`resolve-widget:${KEY}`, JSON.stringify(stored));
      const api = new WidgetApi('https://api.example', KEY, storage);
      expect(api.setIdentity(next)).toBe(true);
      expect(api.hasSession).toBe(false);
      expect(storage.map.has(`resolve-widget:${KEY}`)).toBe(false);
    }
    // Sessions stored before identity binding existed are never restored either.
    storage.setItem(`resolve-widget:${KEY}`, JSON.stringify(session('legacy', 60)));
    expect(new WidgetApi('https://api.example', KEY, storage).hasSession).toBe(false);
  });

  it('posts AI feedback, handover and follow-up email with the visitor token', async () => {
    const calls: { path: string; body: unknown; auth: string }[] = [];
    const conversation = {
      id: 'c'.repeat(24),
      status: 'open',
      createdAt: '2026-12-01T10:00:00.000Z',
      mode: 'human',
      handoverReason: 'customer_requested',
      followUpEmail: null,
      followUpEmailChangesLeft: 3,
    };
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      if (url.endsWith('/widget/sessions')) return Promise.resolve(json(201, session('t1', 60)));
      calls.push({
        path: url.split('/api/v1')[1] ?? '',
        body: init.body ? JSON.parse(init.body as string) : null,
        auth: (init.headers as Record<string, string>)['Authorization'] ?? '',
      });
      return Promise.resolve(json(200, { conversation }));
    });
    const api = new WidgetApi('https://api.example', KEY, memoryStorage());
    expect((await api.feedback('m'.repeat(24), true)).conversation.mode).toBe('human');
    await api.requestHuman();
    await api.followUpEmail('priya@customer.example');
    expect(calls).toEqual([
      {
        path: '/widget/feedback',
        body: { messageId: 'm'.repeat(24), helpful: true },
        auth: 'Bearer t1',
      },
      { path: '/widget/handover', body: {}, auth: 'Bearer t1' },
      {
        path: '/widget/follow-up-email',
        body: { email: 'priya@customer.example' },
        auth: 'Bearer t1',
      },
    ]);
  });

  it('surfaces 409 FEEDBACK_NOT_ALLOWED as an ApiError the UI can handle', async () => {
    vi.stubGlobal('fetch', (url: string) => {
      if (url.endsWith('/widget/sessions')) return Promise.resolve(json(201, session('t1', 60)));
      return Promise.resolve(
        json(409, { error: { code: 'CONFLICT', reason: 'FEEDBACK_NOT_ALLOWED', message: 'no' } }),
      );
    });
    const api = new WidgetApi('https://api.example', KEY, memoryStorage());
    await expect(api.feedback('m'.repeat(24), false)).rejects.toMatchObject({
      status: 409,
      reason: 'FEEDBACK_NOT_ALLOWED',
    });
  });
});

describe('visitor file reads (ADR-0023)', () => {
  const stored = () => {
    const storage = memoryStorage();
    storage.setItem(
      `resolve-widget:${KEY}`,
      JSON.stringify({ ...session('t1', 60), identity: 'anonymous' }),
    );
    return storage;
  };
  const M = 'a'.repeat(24);
  const F = 'b'.repeat(24);

  it('fetches the bytes with the bearer token, no cookies, and the disposition asked for', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(new Response('png', { headers: { 'Content-Type': 'image/png' } }));
    });
    const api = new WidgetApi('https://api.example', KEY, stored());
    const blob = await api.attachment(M, F, 'inline');
    expect(await blob.text()).toBe('png');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      `https://api.example/api/v1/widget/messages/${M}/attachments/${F}?disposition=inline`,
    );
    expect(calls[0]?.init.credentials).toBe('omit');
    expect((calls[0]?.init.headers as Record<string, string>)['Authorization']).toBe('Bearer t1');
  });

  it('retries once with a rotated token after a 401', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      const auth = (init.headers as Record<string, string>)['Authorization'] ?? '';
      seen.push(`${url.includes('/refresh') ? 'refresh' : 'file'} ${auth}`);
      if (url.endsWith('/sessions/refresh')) return Promise.resolve(json(200, session('t2', 60)));
      if (auth === 'Bearer t1')
        return Promise.resolve(json(401, { error: { code: 'UNAUTHENTICATED', message: 'x' } }));
      return Promise.resolve(new Response('pdf'));
    });
    const api = new WidgetApi('https://api.example', KEY, stored());
    await api.attachment(M, F, 'attachment');
    expect(seen).toEqual(['file Bearer t1', 'refresh Bearer t1', 'file Bearer t2']);
  });

  it('a refusal becomes an ApiError with the status and code', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(json(404, { error: { code: 'NOT_FOUND', message: 'No such file' } })),
    );
    const api = new WidgetApi('https://api.example', KEY, stored());
    await expect(api.attachment(M, F, 'inline')).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
    });
  });
});
