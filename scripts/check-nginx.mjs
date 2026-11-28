#!/usr/bin/env node
// Static guard for nginx header inheritance (review H1): nginx drops inherited add_header
// directives in any block that declares its own, so every non-proxy location must include the
// security-headers snippet, and the snippet must keep the mandatory headers.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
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
if (/script-src[^;]*'unsafe-inline'/.test(csp) || /'unsafe-eval'/.test(csp))
  errors.push('snippet: CSP allows unsafe-inline/unsafe-eval scripts');

if (errors.length > 0) {
  process.stderr.write(`nginx header check failed:\n  - ${errors.join('\n  - ')}\n`);
  process.exit(1);
}
process.stdout.write('nginx header check passed\n');
