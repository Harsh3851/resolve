/*
 * Local stand-in for Cloudflare Pages (docs/DEPLOY.md, "Rehearse locally"): serves the Pages
 * build output with its `_headers` rules, the SPA fallback and the Link header Pages derives from
 * an HTML file's preload links (Early Hints), and runs the REAL Pages Function
 * proxy (apps/web/functions/_lib/proxy.ts) for /api/* and /health. The proxy only accepts an
 * https API_ORIGIN, so the local API is addressed as https://api.local and the fetch is
 * redirected to the plain-http API_URL.
 *
 *   API_URL=http://127.0.0.1:3000 PROXY_SHARED_SECRET=... npx tsx scripts/pages-local.mjs
 *   (PORT=8788, PAGES_DIR=apps/web/dist/web/browser)
 */
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { proxyToApi } from '../apps/web/functions/_lib/proxy.js';
import { linkHeaderFromHtml } from './lib/pages-link-header.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const dir = process.env['PAGES_DIR'] ?? join(root, 'apps/web/dist/web/browser');
const apiUrl = (process.env['API_URL'] ?? 'http://127.0.0.1:3000').replace(/\/$/, '');
const port = Number(process.env['PORT'] ?? 8788);
const env = {
  API_ORIGIN: 'https://api.local',
  PROXY_SHARED_SECRET: process.env['PROXY_SHARED_SECRET'] ?? '',
};
/** @type {typeof fetch} */
const fetchToLocal = (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  return fetch(url.replace('https://api.local', apiUrl), init);
};

/** Parses Cloudflare `_headers` (path patterns with `*`, indented `Name: value` lines). */
function readHeaderRules() {
  const file = join(dir, '_headers');
  if (!existsSync(file)) return [];
  /** @type {{ pattern: RegExp, headers: [string, string][] }[]} */
  const rules = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      const re = line
        .trim()
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*');
      rules.push({ pattern: new RegExp(`^${re}$`), headers: [] });
    } else {
      const i = line.indexOf(':');
      rules.at(-1)?.headers.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]);
    }
  }
  return rules;
}
const rules = readHeaderRules();
/** @type {Record<string, string>} */
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

async function handle(req, res) {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  if (url.pathname.startsWith('/api/') || url.pathname === '/health') {
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === 'string') headers.set(k, v);
    }
    headers.set(
      'cf-connecting-ip',
      req.socket.remoteAddress?.replace(/^::ffff:/, '') ?? '127.0.0.1',
    );
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const request = new Request(url, {
      method: req.method ?? 'GET',
      headers,
      ...(hasBody ? { body: Readable.toWeb(req), duplex: 'half' } : {}),
    });
    const response = await proxyToApi(request, env, { fetch: fetchToLocal });
    /** @type {Record<string, string | string[]>} */
    const out = {};
    response.headers.forEach((v, k) => {
      if (k !== 'set-cookie') out[k] = v;
    });
    const cookies = response.headers.getSetCookie();
    if (cookies.length > 0) out['set-cookie'] = cookies;
    res.writeHead(response.status, out);
    if (!response.body) {
      res.end();
      return;
    }
    const reader = response.body.getReader();
    req.on('close', () => void reader.cancel());
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      res.write(value);
    }
    res.end();
    return;
  }
  let file = normalize(join(dir, decodeURIComponent(url.pathname)));
  if (!file.startsWith(dir) || !existsSync(file) || statSync(file).isDirectory()) {
    file = join(dir, 'index.html'); // SPA fallback (Pages does the same without a 404.html)
  }
  const logical = file === join(dir, 'index.html') ? '/index.html' : url.pathname;
  /** @type {Record<string, string>} */
  const headers = {
    'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
  };
  for (const r of rules) {
    if (r.pattern.test(logical) || r.pattern.test(url.pathname)) {
      for (const [k, v] of r.headers) headers[k] = v;
    }
  }
  if (extname(file) === '.html') {
    // Pages derives a Link header (Early Hints) from the page's preload links, hrefs verbatim.
    const link = linkHeaderFromHtml(readFileSync(file, 'utf8'));
    if (link) headers['link'] = link;
  }
  res.writeHead(200, headers);
  createReadStream(file).pipe(res);
}

createServer((req, res) => {
  handle(req, res).catch((err) => {
    res.writeHead(500).end(String(err));
  });
}).listen(port, '127.0.0.1', () => {
  process.stdout.write(`pages-local on http://127.0.0.1:${String(port)} -> ${apiUrl}\n`);
});
