// Static server for the demo host page (a different origin than the API, like a customer site).
// GET /?key=rs_pk_...&api=http://127.0.0.1:3310[&e2e=1][&email=&name=&signature=&expires=]
// [&noblob=1]: a host CSP without blob: images (the widget then shows files as chips).
// DEMO_PORT (default 4320), WIDGET_API_URL (default API origin when `api` is not given).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const port = Number(process.env.DEMO_PORT ?? 4320);
const host = process.env.DEMO_HOST ?? '127.0.0.1';
const defaultApi = process.env.WIDGET_API_URL ?? 'http://127.0.0.1:3310';
const KEY_RE = /^rs_pk_[0-9A-HJKMNP-TV-Z]{26}_[A-Za-z0-9_-]{22}$/;

const escapeAttr = (v) =>
  v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function origin(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

async function page(url) {
  const key = url.searchParams.get('key') ?? '';
  const api = origin(url.searchParams.get('api') ?? defaultApi) ?? origin(defaultApi);
  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    `connect-src ${api}`,
    // The widget shows file previews through blob: URLs (docs/widget-embed.md).
    url.searchParams.get('noblob') === '1' ? "img-src 'self' data:" : "img-src 'self' data: blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "require-trusted-types-for 'script'",
    "trusted-types 'none'",
  ].join('; ');
  let widget = '<!-- add ?key=rs_pk_... to load the widget -->';
  if (KEY_RE.test(key)) {
    const attrs = {
      src: '/widget.js',
      'data-workspace-key': key,
      'data-api': api,
      ...(url.searchParams.get('e2e') === '1' ? { 'data-test-open-shadow': '1' } : {}),
    };
    for (const name of ['email', 'name', 'signature', 'expires']) {
      const value = url.searchParams.get(name);
      if (value) attrs[`data-user-${name}`] = value;
    }
    widget = `<script ${Object.entries(attrs)
      .map(([k, v]) => `${k}="${escapeAttr(v)}"`)
      .join(' ')} async></script>`;
  }
  const template = await readFile(`${root}demo/index.html`, 'utf8');
  return template.replace('%%CSP%%', escapeAttr(csp)).replace('%%WIDGET%%', widget);
}

const FILES = {
  '/demo.css': ['demo/demo.css', 'text/css; charset=utf-8'],
  '/widget.js': ['dist/widget.js', 'text/javascript; charset=utf-8'],
  '/widget.js.map': ['dist/widget.js.map', 'application/json; charset=utf-8'],
};

createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://${host}:${String(port)}`);
  const send = (status, type, body) => {
    res.writeHead(status, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  };
  (async () => {
    if (url.pathname === '/' || url.pathname === '/index.html') {
      send(200, 'text/html; charset=utf-8', await page(url));
      return;
    }
    const file = FILES[url.pathname];
    if (!file) {
      send(404, 'text/plain; charset=utf-8', 'not found');
      return;
    }
    send(200, file[1], await readFile(`${root}${file[0]}`));
  })().catch((err) => {
    send(500, 'text/plain; charset=utf-8', err instanceof Error ? err.message : 'error');
  });
}).listen(port, host, () => {
  process.stdout.write(`widget demo on http://${host}:${String(port)}\n`);
});
