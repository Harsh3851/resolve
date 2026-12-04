#!/usr/bin/env node
// Security-header guard for both production edges (H1, N1):
// - nginx (self-host): every non-proxy location must include the snippet, because nginx drops
//   inherited add_header directives in any block that declares its own;
// - Cloudflare Pages: apps/web/public/_headers must equal the rendering of the same snippet;
// - the snippet must keep the mandatory headers and a strict CSP.
// Usage: node scripts/check-headers.mjs [nginx.conf]
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PAGES_HEADERS, renderPagesHeaders, root } from './lib/security-headers.mjs';

const conf = readFileSync(process.argv[2] ?? resolve(root, 'apps/web/nginx.conf'), 'utf8').replace(
  /#.*$/gm,
  '',
);
const snippet = readFileSync(resolve(root, 'deploy/nginx/security-headers.conf'), 'utf8');
const INCLUDE = 'include /etc/nginx/snippets/security-headers.conf;';
const errors = [];

/** Returns [header, body] for every `location ... { ... }` block (no nested locations used). */
function locations(text) {
  const out = [];
  const re = /location\s+([^{]+)\{/g;
  let m;
  while ((m = re.exec(text))) {
    let depth = 1;
    let i = re.lastIndex;
    while (depth > 0 && i < text.length) {
      if (text[i] === '{') depth++;
      if (text[i] === '}') depth--;
      i++;
    }
    out.push([m[1].trim(), text.slice(re.lastIndex, i - 1)]);
  }
  return out;
}

for (const [where, body] of locations(conf)) {
  const proxied = /\bproxy_pass\b/.test(body);
  const hasInclude = body.includes(INCLUDE);
  if (/\badd_header\b/.test(body) && !hasInclude)
    errors.push(`location ${where}: add_header without the security snippet`);
  if (!proxied && !hasInclude)
    errors.push(`location ${where}: static location must include the security snippet`);
}
if (/^\s*add_header\b/m.test(conf.replace(/location\s+[^{]+\{[^}]*\}/g, ''))) {
  errors.push(
    'server-level add_header is not inherited by locations that set headers; use the snippet',
  );
}
for (const h of [
  'Content-Security-Policy',
  'X-Frame-Options',
  'X-Content-Type-Options',
  'Referrer-Policy',
  'Permissions-Policy',
]) {
  if (!new RegExp(`^add_header ${h} .* always;$`, 'm').test(snippet))
    errors.push(`snippet: missing ${h} (with always)`);
}
const csp = /^add_header Content-Security-Policy "([^"]+)"/m.exec(snippet)?.[1] ?? '';
for (const d of [
  "frame-ancestors 'none'",
  "object-src 'none'",
  "require-trusted-types-for 'script'",
]) {
  if (!csp.includes(d)) errors.push(`snippet: CSP lacks ${d}`);
}
if (!/(^|;\s*)script-src 'self'(;|$)/.test(csp)) {
  errors.push("snippet: script-src must be exactly 'self' (no inline handlers, hashes or nonces)");
}
// Attachment previews are blob: URLs the app creates (ADR-0022); without blob: every thumbnail
// breaks in production while the dev server (no CSP) still shows it. Remote images stay refused.
const imgSrc = /(?:^|;\s*)img-src ([^;]*)/.exec(csp)?.[1]?.trim().split(/\s+/) ?? [];
if (!imgSrc.includes('blob:'))
  errors.push('snippet: img-src must allow blob: (attachment previews)');
if (imgSrc.some((s) => /^(https?:|\*)/.test(s) || s.includes('*')))
  errors.push('snippet: img-src must not allow remote origins');
if (/script-src[^;]*'unsafe-inline'/.test(csp) || /'unsafe-eval'/.test(csp))
  errors.push('snippet: CSP allows unsafe-inline/unsafe-eval scripts');

if (!existsSync(PAGES_HEADERS)) {
  errors.push('apps/web/public/_headers is missing; run npm run headers:gen');
} else if (readFileSync(PAGES_HEADERS, 'utf8') !== renderPagesHeaders()) {
  errors.push(
    'apps/web/public/_headers is out of sync with the nginx snippet; run npm run headers:gen',
  );
}

if (errors.length > 0) {
  process.stderr.write(`security header check failed:\n  - ${errors.join('\n  - ')}\n`);
  process.exit(1);
}
process.stdout.write('security header check passed (nginx + Cloudflare Pages)\n');
