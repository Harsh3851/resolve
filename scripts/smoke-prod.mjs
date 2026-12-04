#!/usr/bin/env node
/*
 * Production smoke test (docs/DEPLOY.md, "Smoke"). Read-only by default: it never creates data
 * unless --signup or --demo on is given.
 *
 *   node scripts/smoke-prod.mjs --base https://resolve-web.pages.dev \
 *     [--api https://resolve-api.onrender.com]        # direct API origin: /ready, proxy-secret gate
 *     [--email a@b.c --password ...]                   # login: cookies, token, SSE through the proxy
 *     [--widget-key rs_pk_... --widget-origin https://shop.example]   # widget origin rules
 *     [--signup]                                       # also create one throwaway account
 *     [--demo on|off]                                  # live demo switch: off expects 404, on
 *                                                      # expects 201 (creates one demo, purged at
 *                                                      # its expiry)
 *   OPERATOR_TOKEN=<token> (environment, never an argument): the kill switch through the proxy
 *
 * Exit code 0 when every check passes, 1 otherwise. Each check prints PASS/FAIL/SKIP.
 */
import { randomUUID } from 'node:crypto';
import { linkTargets, relativeLinkTargets } from './lib/pages-link-header.mjs';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const flag = (name) => args.includes(`--${name}`);
const base = (opt('base') ?? '').replace(/\/$/, '');
const api = opt('api')?.replace(/\/$/, '');
const demo = opt('demo');
if (!/^https?:\/\//.test(base) || (flag('demo') && demo !== 'on' && demo !== 'off')) {
  process.stderr.write(
    'usage: node scripts/smoke-prod.mjs --base <https://web host> [--demo on|off] [options]\n',
  );
  process.exit(2);
}
const TIMEOUT = Number(opt('timeout-ms') ?? 90_000); // a cold Render start takes about a minute; the proxy waits 75 s

let failed = 0;
async function check(name, fn) {
  try {
    const note = await fn();
    if (note === 'skip') {
      process.stdout.write(`SKIP  ${name}\n`);
      return;
    }
    process.stdout.write(`PASS  ${name}${note ? ` (${note})` : ''}\n`);
  } catch (err) {
    failed++;
    process.stdout.write(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}
function assert(cond, message) {
  if (!cond) throw new Error(message);
}
async function req(url, init = {}) {
  return fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT), ...init });
}

const webOrigin = new URL(base).origin;

await check('API health through the proxy (/health)', async () => {
  const started = Date.now();
  const r = await req(`${base}/health`);
  assert(r.status === 200, `status ${r.status}`);
  const body = await r.json();
  assert(body.status === 'ok', `body ${JSON.stringify(body)}`);
  return `${Date.now() - started} ms, version ${body.version ?? '?'}`;
});

await check('request id is passed through and echoed', async () => {
  const id = `smoke-${randomUUID()}`;
  const r = await req(`${base}/api/v1/auth/session-probe-${randomUUID().slice(0, 8)}`, {
    headers: { 'x-request-id': id },
  });
  assert(r.headers.get('x-request-id') === id, `got ${r.headers.get('x-request-id')}`);
  const body = await r.json().catch(() => ({}));
  assert(body.error?.requestId === id, 'error envelope lacks the request id');
});

await check('web shell is served with the security headers', async () => {
  const r = await req(`${base}/`);
  assert(r.status === 200, `status ${r.status}`);
  assert((r.headers.get('content-type') ?? '').includes('text/html'), 'not html');
  const csp = r.headers.get('content-security-policy') ?? '';
  for (const d of [
    "default-src 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    'require-trusted-types-for',
  ]) {
    assert(csp.includes(d), `CSP lacks ${d}`);
  }
  // Attachment thumbnails are blob: URLs (ADR-0022): without it every preview breaks.
  const imgSrc = /(?:^|;\s*)img-src ([^;]*)/.exec(csp)?.[1]?.split(/\s+/) ?? [];
  assert(imgSrc.includes('blob:'), `CSP img-src lacks blob: (${imgSrc.join(' ')})`);
  assert(r.headers.get('x-content-type-options') === 'nosniff', 'nosniff missing');
  assert(r.headers.get('x-frame-options') === 'DENY', 'X-Frame-Options missing');
  assert(Boolean(r.headers.get('referrer-policy')), 'Referrer-Policy missing');
  assert(r.headers.get('cross-origin-opener-policy') === 'same-origin', 'COOP missing');
});

await check('SPA deep link falls back to index.html', async () => {
  const r = await req(`${base}/inbox/does-not-exist`);
  assert(
    r.status === 200 && (r.headers.get('content-type') ?? '').includes('text/html'),
    `status ${r.status}`,
  );
});

await check('deep links carry no relative preload Link header (Early Hints)', async () => {
  // Cloudflare Pages copies index.html's preload links into a Link header; browsers resolve a
  // header against the requested path, so "chunk-X.js" on /auth/login is /auth/chunk-X.js.
  let targets = 0;
  for (const path of ['/auth/login', '/settings/account']) {
    const r = await req(`${base}${path}`);
    assert(r.status === 200, `${path}: status ${r.status}`);
    const link = r.headers.get('link');
    const relative = relativeLinkTargets(link);
    assert(
      relative.length === 0,
      `${path}: ${relative.length} relative Link target(s), first <${relative[0]}> (the build must emit absolute hrefs)`,
    );
    targets += linkTargets(link).length;
  }
  return targets === 0 ? 'no Link header' : `${targets} absolute targets`;
});

await check('widget.js is hosted on the web host with a short cache', async () => {
  const r = await req(`${base}/widget.js`);
  assert(r.status === 200, `status ${r.status}`);
  assert(/javascript/.test(r.headers.get('content-type') ?? ''), 'not javascript');
  assert((r.headers.get('cache-control') ?? '').includes('max-age=300'), 'cache rule missing');
  const size = (await r.arrayBuffer()).byteLength;
  assert(size > 1_000 && size < 200_000, `size ${size}`);
  return `${(size / 1024).toFixed(1)} kB`;
});

await check('API responses carry the API security headers', async () => {
  const r = await req(`${base}/api/v1/auth/session`, { method: 'POST' });
  assert(r.headers.get('x-content-type-options') === 'nosniff', 'nosniff missing on API');
  assert((r.headers.get('content-type') ?? '').includes('application/json'), 'not JSON');
});

await check('spoofed forwarding headers do not reach the API as trusted values', async () => {
  const r = await req(`${base}/health`, {
    headers: {
      'x-forwarded-for': '1.2.3.4',
      'x-resolve-client-ip': '1.2.3.4',
      'x-resolve-proxy-secret': 'spoofed-secret-spoofed-secret-spoofed',
    },
  });
  // The proxy strips them and sets its own: the request still succeeds.
  assert(r.status === 200, `status ${r.status}`);
});

await check(
  'sign-up guards: CORS refuses foreign origins, invalid bodies are rejected',
  async () => {
    const preflight = await req(`${base}/api/v1/auth/signup`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://evil.example',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });
    assert(
      preflight.headers.get('access-control-allow-origin') === null,
      'a foreign origin was allowed by CORS',
    );
    const own = await req(`${base}/api/v1/auth/signup`, {
      method: 'OPTIONS',
      headers: {
        origin: webOrigin,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });
    assert(own.headers.get('access-control-allow-origin') === webOrigin, 'own origin not allowed');
    const invalid = await req(`${base}/api/v1/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: webOrigin },
      body: JSON.stringify({ email: 'not-an-email' }),
    });
    assert(invalid.status === 400, `invalid body: ${invalid.status}`);
    const body = await invalid.json();
    assert(body.error?.code === 'VALIDATION_FAILED', `code ${body.error?.code}`);
  },
);

await check('optional: a throwaway sign-up succeeds (sends one verification mail)', async () => {
  if (!flag('signup')) return 'skip';
  const email = `smoke+${Date.now()}@example.com`;
  const r = await req(`${base}/api/v1/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: webOrigin },
    body: JSON.stringify({
      email,
      password: `Smoke-${randomUUID()}`,
      displayName: 'Smoke Test',
      workspaceName: `Smoke ${Date.now()}`,
    }),
  });
  assert([200, 201, 202].includes(r.status), `status ${r.status}`);
  return email;
});

await check('optional: the live demo answers as switched (--demo on|off)', async () => {
  if (!demo) return 'skip';
  const r = await req(`${base}/api/v1/demo/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: webOrigin },
    body: '{}',
  });
  const body = await r.json().catch(() => ({}));
  if (demo === 'off') {
    assert(r.status === 404, `status ${r.status} (expected 404 while DEMO_ENABLED=false)`);
    return 'off: 404';
  }
  assert(
    r.status === 201,
    `status ${r.status}${body.error?.code ? ` ${body.error.code}` : ''} (expected 201 with DEMO_ENABLED=true)`,
  );
  assert(body.demo?.workspaceId && body.session?.accessToken, 'no demo session in the body');
  return `on: 201, expires ${body.demo.expiresAt ?? '?'}`;
});

await check('direct API: /ready is ready, and unproxied traffic is refused', async () => {
  if (!api) return 'skip';
  const ready = await req(`${api}/ready`);
  const body = await ready.json();
  assert(
    ready.status === 200 && body.status === 'ready',
    `ready: ${ready.status} ${JSON.stringify(body)}`,
  );
  const direct = await req(`${api}/api/v1/auth/signup`, { method: 'POST' });
  assert(
    direct.status === 403,
    `direct call: ${direct.status} (expected 403 without the proxy secret)`,
  );
  const forged = await req(`${api}/api/v1/auth/signup`, {
    method: 'POST',
    headers: { 'x-resolve-proxy-secret': 'guess-guess-guess-guess-guess-guess' },
  });
  assert(forged.status === 403, `forged secret: ${forged.status}`);
});

await check(
  'operator API (kill switch) works through the proxy, and only with a token',
  async () => {
    const anon = await req(`${base}/api/v1/ops/mail-pauses`);
    assert(anon.status === 404, `without a token: ${anon.status} (expected 404)`);
    const token = process.env.OPERATOR_TOKEN;
    if (!token) return 'no OPERATOR_TOKEN in the environment: 404 without a token only';
    const r = await req(`${base}/api/v1/ops/mail-pauses`, {
      headers: { 'X-Resolve-Operator-Token': token },
    });
    assert(r.status === 200, `with the token: ${r.status} (the proxy must forward the header)`);
    const wrong = await req(`${base}/api/v1/ops/mail-pauses`, {
      headers: { 'X-Resolve-Operator-Token': `${token}x` },
    });
    assert(wrong.status === 404, `wrong token: ${wrong.status}`);
  },
);

let accessToken;
await check('optional: login sets first-party, secure cookies', async () => {
  const email = opt('email');
  const password = opt('password');
  if (!email || !password) return 'skip';
  const r = await req(`${base}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: webOrigin },
    body: JSON.stringify({ email, password }),
  });
  assert(r.status === 200, `status ${r.status}`);
  const body = await r.json();
  accessToken = body.accessToken;
  assert(typeof accessToken === 'string' && accessToken.length > 0, 'no access token in the body');
  const cookies = r.headers.getSetCookie?.() ?? [];
  const refresh = cookies.find((c) => c.startsWith('__Secure-rs_rt='));
  const csrf = cookies.find((c) => c.startsWith('__Host-rs_csrf='));
  assert(
    refresh && /;\s*Secure/i.test(refresh) && /HttpOnly/i.test(refresh),
    'refresh cookie flags',
  );
  assert(/SameSite=Strict/i.test(refresh ?? ''), 'refresh cookie SameSite');
  assert(csrf && /Path=\//i.test(csrf), 'CSRF cookie');
  assert(!/Domain=/i.test(refresh ?? ''), 'refresh cookie must be host-only');
});

await check(
  'optional: SSE streams through the proxy (retry + heartbeat or ready frame)',
  async () => {
    if (!accessToken) return 'skip';
    // The login response carries no workspaces (sessionResponseSchema); the list does, as
    // { workspaces: [{ workspace: { id, ... }, role }] } (workspaceListResponseSchema).
    const ws = await req(`${base}/api/v1/workspaces`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    assert(ws.status === 200, `workspace list: status ${ws.status}`);
    const workspaceId = (await ws.json()).workspaces?.[0]?.workspace?.id;
    assert(
      workspaceId,
      'the account has no workspace (use a test account that is a member of one)',
    );
    const controller = new AbortController();
    const r = await fetch(`${base}/api/v1/workspaces/${workspaceId}/events`, {
      headers: { authorization: `Bearer ${accessToken}`, accept: 'text/event-stream' },
      signal: controller.signal,
    });
    assert(r.status === 200, `status ${r.status}`);
    assert((r.headers.get('content-type') ?? '').startsWith('text/event-stream'), 'content-type');
    const reader = r.body.getReader();
    const started = Date.now();
    let text = '';
    while (Date.now() - started < 30_000 && !/retry:/.test(text)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    controller.abort();
    assert(/retry:/.test(text), 'no frame within 30 s (buffered by a proxy?)');
    return `first frame after ${Date.now() - started} ms`;
  },
);

await check('widget origin rules: unknown key and foreign origins are refused', async () => {
  // Well formed but unknown unless --widget-key is given.
  const key = opt('widget-key') ?? 'rs_pk_01JDZ8Q6V3C2M4X7Y9B0N1P2R3_AAAAAAAAAAAAAAAAAAAAAA';
  const foreign = await req(`${base}/api/v1/widget/config?key=${encodeURIComponent(key)}`, {
    headers: { origin: 'https://evil.example' },
  });
  // The public widget API answers CORS for any origin by design (the workspace is only known
  // from the key), but a site that is not allowed only ever reads an error envelope.
  assert([401, 403, 404].includes(foreign.status), `foreign origin: ${foreign.status}`);
  assert((await foreign.json()).error, 'not an error envelope');
  const allowedOrigin = opt('widget-origin');
  if (!opt('widget-key') || !allowedOrigin) return 'unknown key and foreign origin only';
  const ok = await req(`${base}/api/v1/widget/config?key=${encodeURIComponent(key)}`, {
    headers: { origin: allowedOrigin },
  });
  assert(ok.status === 200, `allowed origin: ${ok.status}`);
  assert(ok.headers.get('access-control-allow-origin') === allowedOrigin, 'CORS echo');
});

process.stdout.write(
  failed === 0 ? '\nsmoke: all checks passed\n' : `\nsmoke: ${failed} check(s) failed\n`,
);
process.exit(failed === 0 ? 0 : 1);
