import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  sessionResponseSchema,
  workspaceListResponseSchema,
  type SessionResponse,
  type WorkspaceListResponse,
} from '@resolve/shared';
import {
  linkHeaderFromHtml,
  linkTargets,
  relativeLinkTargets,
} from '../../../../scripts/lib/pages-link-header.mjs';

/*
 * scripts/smoke-prod.mjs against a stand-in for the production edge (Pages + proxied API). The
 * stand-in answers with the real response contracts (parsed by the shared schemas below), so a
 * check that reads a field the API does not send fails here, not on the first production run.
 */

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const WORKSPACE_ID = '01JDZ8Q6V3C2M4X7Y9B0N1P2R3';
const USER_ID = '01JDZ8Q6V3C2M4X7Y9B0N1P2R4';
const NOW = '2026-12-03T10:00:00.000Z';

const SESSION: SessionResponse = sessionResponseSchema.parse({
  accessToken: 'stub-access-token',
  tokenType: 'Bearer',
  expiresIn: 900,
  user: {
    id: USER_ID,
    email: 'smoke@example.com',
    displayName: 'Smoke Test',
    emailVerified: true,
    createdAt: NOW,
  },
});
const MEMBERSHIPS: WorkspaceListResponse = workspaceListResponseSchema.parse({
  workspaces: [
    {
      workspace: {
        id: WORKSPACE_ID,
        name: 'Smoke',
        slug: 'smoke',
        plan: 'free',
        createdAt: NOW,
      },
      role: 'owner',
    },
  ],
});

interface EdgeBehaviour {
  /** Body of GET /api/v1/workspaces. */
  memberships: WorkspaceListResponse;
  /** `Link` header on HTML responses (what Cloudflare Pages derives from index.html). */
  htmlLink: string | null;
  /** `Content-Security-Policy` on HTML responses. */
  csp: string;
}

/** The directives the smoke script checks; `img-src` as production sends it (`_headers`). */
const CSP_WITHOUT_IMG =
  "default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'";
const CSP = `${CSP_WITHOUT_IMG}; img-src 'self' data: blob:`;

let edge: Server;
let base = '';
let behaviour: EdgeBehaviour;
const seen: string[] = [];

interface Reply {
  status: number;
  headers: Record<string, string | string[]>;
  body: string;
  /** Keep the response open after the body (an event stream). */
  stream?: boolean;
}

function html(): Reply {
  return {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': behaviour.csp,
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'strict-origin-when-cross-origin',
      'cross-origin-opener-policy': 'same-origin',
      ...(behaviour.htmlLink ? { link: behaviour.htmlLink } : {}),
    },
    body: '<!doctype html><title>Resolve</title>',
  };
}

function json(status: number, body: unknown, headers: Reply['headers'] = {}): Reply {
  return {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
      ...headers,
    },
    body: JSON.stringify(body),
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

const unauthenticated = () => json(401, { error: { code: 'UNAUTHENTICATED', message: 'no' } });

async function route(req: IncomingMessage): Promise<Reply> {
  const path = new URL(req.url ?? '/', base).pathname;
  seen.push(`${req.method ?? ''} ${path}`);
  if (path === '/health') return json(200, { status: 'ok', version: 'test' });
  if (path === '/widget.js') {
    return {
      status: 200,
      headers: {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'public, max-age=300, must-revalidate',
      },
      body: `/* widget */${'x'.repeat(2_000)}`,
    };
  }
  if (!path.startsWith('/api/')) return html();
  if (path === '/api/v1/auth/signup') {
    if (req.method !== 'OPTIONS') {
      return json(400, { error: { code: 'VALIDATION_FAILED', message: 'invalid' } });
    }
    const allowed = req.headers.origin === base;
    return {
      status: 204,
      headers: allowed ? { 'access-control-allow-origin': base } : {},
      body: '',
    };
  }
  if (path === '/api/v1/auth/login') {
    const body = JSON.parse(await readBody(req)) as { email?: string; password?: string };
    if (body.email !== 'smoke@example.com' || body.password !== 'correct-password') {
      return unauthenticated();
    }
    return json(200, SESSION, {
      'set-cookie': [
        '__Secure-rs_rt=stub; Path=/api/v1/auth; HttpOnly; Secure; SameSite=Strict',
        '__Host-rs_csrf=stub; Path=/; Secure; SameSite=Strict',
      ],
    });
  }
  const authed = req.headers.authorization === `Bearer ${SESSION.accessToken}`;
  if (path === '/api/v1/workspaces') {
    return authed ? json(200, behaviour.memberships) : unauthenticated();
  }
  if (path === `/api/v1/workspaces/${WORKSPACE_ID}/events` && authed) {
    return {
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' },
      body: 'retry: 3000\n\n',
      stream: true,
    };
  }
  if (path === '/api/v1/widget/config') return unauthenticated();
  const requestId = req.headers['x-request-id'];
  return json(
    404,
    { error: { code: 'NOT_FOUND', message: 'not found', requestId } },
    typeof requestId === 'string' ? { 'x-request-id': requestId } : {},
  );
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const reply = await route(req);
  res.writeHead(reply.status, reply.headers);
  if (reply.stream) res.write(reply.body);
  else res.end(reply.body);
}

beforeAll(async () => {
  edge = createServer((req, res) => {
    handle(req, res).catch(() => {
      res.destroy();
    });
  });
  await new Promise<void>((r) => edge.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${String((edge.address() as AddressInfo).port)}`;
});

afterAll(async () => {
  edge.closeAllConnections();
  await new Promise((r) => edge.close(r));
});

function runSmoke(
  args: string[],
  over: Partial<EdgeBehaviour> = {},
): Promise<{ code: number | null; stdout: string }> {
  behaviour = { memberships: MEMBERSHIPS, htmlLink: null, csp: CSP, ...over };
  seen.length = 0;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['scripts/smoke-prod.mjs', '--base', base, ...args], {
      cwd: ROOT,
      env: { PATH: process.env['PATH'] ?? '' },
    });
    let stdout = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.on('close', (code) => {
      resolve({ code, stdout });
    });
  });
}

const line = (stdout: string, name: string) =>
  stdout.split('\n').find((l) => l.includes(name)) ?? '';
const LOGIN = ['--email', 'smoke@example.com', '--password', 'correct-password'];
const SSE = 'optional: SSE streams through the proxy';
const HINTS = 'deep links carry no relative preload Link header';
const HEADERS = 'web shell is served with the security headers';

describe('scripts/smoke-prod.mjs', () => {
  it('passes every check against an edge that answers with the real contracts', async () => {
    const r = await runSmoke([]);
    expect(r.stdout).toContain('smoke: all checks passed');
    expect(r.stdout).not.toContain('FAIL');
    expect(r.code).toBe(0);
    // Without credentials the session checks are skipped, not failed.
    expect(line(r.stdout, SSE)).toMatch(/^SKIP/);
  });

  it('with --email/--password, finds the workspace in the list response and opens its stream', async () => {
    const r = await runSmoke(LOGIN);
    expect(line(r.stdout, 'optional: login sets first-party')).toMatch(/^PASS/);
    expect(line(r.stdout, SSE)).toMatch(/^PASS/);
    expect(r.code).toBe(0);
    // The id comes from workspaces[0].workspace.id of GET /workspaces (login returns none).
    expect(seen).toContain('GET /api/v1/workspaces');
    expect(seen).toContain(`GET /api/v1/workspaces/${WORKSPACE_ID}/events`);
  });

  it('fails the stream check with a clear reason when the account has no workspace', async () => {
    const r = await runSmoke(LOGIN, { memberships: { workspaces: [] } });
    expect(line(r.stdout, SSE)).toMatch(/^FAIL.*the account has no workspace/);
    expect(r.code).toBe(1);
  });

  it('fails the login check on wrong credentials and skips the stream check', async () => {
    const r = await runSmoke(['--email', 'smoke@example.com', '--password', 'wrong']);
    expect(line(r.stdout, 'optional: login sets first-party')).toMatch(/^FAIL.*status 401/);
    expect(line(r.stdout, SSE)).toMatch(/^SKIP/);
    expect(r.code).toBe(1);
  });

  it('fails when the shell CSP does not allow blob: images (attachment thumbnails, ADR-0023)', async () => {
    // What production sent before the fix: every thumbnail in the dashboard was a broken image.
    const old = await runSmoke([], { csp: `${CSP_WITHOUT_IMG}; img-src 'self' data:` });
    expect(line(old.stdout, HEADERS)).toMatch(/^FAIL.*CSP img-src lacks blob: \('self' data:\)/);
    expect(old.code).toBe(1);
    // "blob:" under another directive does not count.
    const other = await runSmoke([], {
      csp: `${CSP_WITHOUT_IMG}; img-src 'self'; media-src blob:`,
    });
    expect(line(other.stdout, HEADERS)).toMatch(/^FAIL.*CSP img-src lacks blob:/);
    expect(other.code).toBe(1);
  });

  it('fails when a deep link answers with a relative preload Link header (production finding F7)', async () => {
    // What Cloudflare Pages sent for index.html before the build emitted absolute hrefs.
    const r = await runSmoke([], {
      htmlLink:
        '<chunk-6BPAVQWA.js>; rel="modulepreload", </chunk-O7YQ7ER4.js>; rel="modulepreload"',
    });
    expect(line(r.stdout, HINTS)).toMatch(
      /^FAIL.*\/auth\/login: 1 relative Link target\(s\), first <chunk-6BPAVQWA\.js>/,
    );
    expect(r.code).toBe(1);
  });

  it('passes when every preload Link target is root-absolute or a full URL', async () => {
    const r = await runSmoke([], {
      htmlLink:
        '</chunk-6BPAVQWA.js>; rel="modulepreload", <https://fonts.example/>; rel="preconnect"',
    });
    expect(line(r.stdout, HINTS)).toMatch(/^PASS.*4 absolute targets/);
    expect(r.code).toBe(0);
    expect(seen).toContain('GET /auth/login');
    expect(seen).toContain('GET /settings/account');
  });
});

describe('scripts/lib/pages-link-header.mjs (the Link header Cloudflare Pages derives)', () => {
  const page = (links: string) =>
    `<!doctype html><html><head><base href="/"><link rel="icon" href="favicon.svg">${links}</head></html>`;

  it('lists preload, preconnect and modulepreload links with their hrefs verbatim', () => {
    const header = linkHeaderFromHtml(
      page(
        '<link rel="modulepreload" href="chunk-A.js"><link rel="stylesheet" href="styles.css">' +
          "<link href='/font.woff2' rel=preload as=font crossorigin>" +
          '<link rel="preconnect" href="https://cdn.example">',
      ),
    );
    expect(header).toBe(
      '<chunk-A.js>; rel="modulepreload", </font.woff2>; rel="preload"; as=font, <https://cdn.example>; rel="preconnect"',
    );
    expect(linkTargets(header)).toEqual(['chunk-A.js', '/font.woff2', 'https://cdn.example']);
    // <base href> does not apply to a header: only the bare file name depends on the path.
    expect(relativeLinkTargets(header)).toEqual(['chunk-A.js']);
  });

  it('yields no header for a page without such links, and no targets for a missing header', () => {
    expect(linkHeaderFromHtml(page('<link rel="stylesheet" href="styles.css">'))).toBeNull();
    expect(linkTargets(null)).toEqual([]);
    expect(relativeLinkTargets(undefined)).toEqual([]);
    expect(relativeLinkTargets('<./chunk-A.js>; rel="modulepreload"')).toEqual(['./chunk-A.js']);
    expect(relativeLinkTargets('<//cdn.example/a.js>; rel="modulepreload"')).toEqual([]);
  });
});
