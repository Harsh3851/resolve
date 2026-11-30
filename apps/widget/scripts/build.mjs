// Bundles the widget into one minified IIFE and fails when it exceeds the size budget
// (PLAN Phase 7: < 50 kB gzip).
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = fileURLToPath(new URL('..', import.meta.url));
const outfile = `${root}dist/widget.js`;
export const BUDGET_GZIP_BYTES = 50 * 1024;

await build({
  entryPoints: [`${root}src/index.ts`],
  outfile,
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2020'],
  platform: 'browser',
  sourcemap: 'linked',
  legalComments: 'none',
  logLevel: 'warning',
});

const code = readFileSync(outfile);
const gzip = gzipSync(code, { level: 9 }).length;
console.log(
  `widget.js: ${String(code.length)} bytes raw, ${String(gzip)} bytes gzip (budget ${String(BUDGET_GZIP_BYTES)})`,
);
if (gzip > BUDGET_GZIP_BYTES) {
  console.error('widget.js exceeds the gzip size budget');
  process.exit(1);
}
