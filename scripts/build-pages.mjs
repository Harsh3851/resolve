#!/usr/bin/env node
/*
 * Cloudflare Pages build (docs/DEPLOY-SETUP.md, step 3). Pages project settings:
 *   Root directory: apps/web      Build command: cd ../.. && npm ci && node scripts/build-pages.mjs
 *   Output directory: dist/web/browser      (functions/ in apps/web is picked up automatically)
 * Builds the shared package, the Angular app and the chat widget, copies widget.js next to
 * index.html (embed URL https://<pages host>/widget.js), typechecks the Pages Functions and
 * checks that the security headers file is in sync and present in the output.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { linkHeaderFromHtml, relativeLinkTargets } from './lib/pages-link-header.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = `${root}apps/web/dist/web/browser`;
const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, stdio: 'inherit' });

run('node', ['scripts/check-headers.mjs']);
run('npm', ['run', 'build:shared']);
run('npx', ['tsc', '-p', 'apps/web/functions/tsconfig.json', '--noEmit']);
run('npm', ['run', 'build', '-w', '@resolve/web']);
run('npm', ['run', 'build', '-w', '@resolve/widget']);

copyFileSync(`${root}apps/widget/dist/widget.js`, `${out}/widget.js`);
for (const f of ['index.html', '_headers', '_routes.json', 'widget.js']) {
  if (!existsSync(`${out}/${f}`)) throw new Error(`Pages output is missing ${f}`);
}
const headers = readFileSync(`${out}/_headers`, 'utf8');
if (!headers.includes('Content-Security-Policy') || !headers.includes('/widget.js')) {
  throw new Error('Pages _headers lacks the CSP or the widget rule');
}
// Pages copies index.html's preload links into a Link header, which browsers resolve against the
// requested path (a deep link), not <base href>: every such href must be absolute.
const relative = relativeLinkTargets(linkHeaderFromHtml(readFileSync(`${out}/index.html`, 'utf8')));
if (relative.length > 0) {
  throw new Error(
    `index.html has ${relative.length} relative preload href(s), first "${relative[0]}": keep "deployUrl": "/" in apps/web/angular.json`,
  );
}
// Only the API proxy may invoke the Function (each invocation counts against the free daily
// Functions quota; static files are free). Release security RS-M5.
const routes = JSON.parse(readFileSync(`${out}/_routes.json`, 'utf8'));
if (JSON.stringify(routes.include) !== JSON.stringify(['/api/*', '/health'])) {
  throw new Error('Pages _routes.json must include exactly /api/* and /health');
}
const kb = (f) => (statSync(`${out}/${f}`).size / 1024).toFixed(1);
process.stdout.write(`Pages output ready: ${out} (widget.js ${kb('widget.js')} kB)\n`);
