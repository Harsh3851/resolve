#!/usr/bin/env node
// Blocking production audit: runs `npm audit --omit=dev --audit-level=high` and fails on any
// high/critical advisory that is not covered by a current, documented exception in
// audit-exceptions.json. Expired exceptions fail too, so they are revisited (ADR-0015).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { exceptions } = JSON.parse(readFileSync(resolve(root, 'audit-exceptions.json'), 'utf8'));

function parseDate(ddmmyyyy) {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(ddmmyyyy ?? '');
  return m
    ? new Date(Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]), 23, 59, 59))
    : undefined;
}

let raw;
try {
  raw = execFileSync('npm', ['audit', '--omit=dev', '--audit-level=high', '--json'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
} catch (err) {
  // npm audit exits non-zero when it finds advisories; the JSON is still on stdout.
  raw = err.stdout;
  if (!raw) throw err;
}
const report = JSON.parse(raw);
if (report.error) throw new Error(`npm audit failed: ${JSON.stringify(report.error)}`);

const now = new Date();
const problems = [];
const active = new Map();
for (const e of exceptions) {
  const expires = parseDate(e.expires);
  if (!e.id || !e.reason || !e.control || !e.owner || !expires) {
    problems.push(
      `exception ${e.id ?? '(no id)'} is missing id/reason/control/owner/expires (DD-MM-YYYY)`,
    );
  } else if (expires < now) {
    problems.push(`exception ${e.id} expired on ${e.expires}; re-assess or upgrade`);
  } else {
    active.set(e.id, e);
  }
}

const found = new Map();
for (const vuln of Object.values(report.vulnerabilities ?? {})) {
  for (const via of vuln.via) {
    if (typeof via !== 'object' || !['high', 'critical'].includes(via.severity)) continue;
    const id = String(via.url).split('/').pop();
    found.set(id, `${via.severity} ${via.name}: ${via.title} (${id})`);
  }
}

const used = new Set();
for (const [id, text] of found) {
  if (active.has(id)) used.add(id);
  else problems.push(`unexcepted advisory: ${text}`);
}
for (const id of active.keys()) {
  if (!used.has(id))
    process.stdout.write(`note: exception ${id} no longer matches any advisory; remove it\n`);
}

process.stdout.write(
  `production advisories (high/critical): ${found.size}, excepted: ${used.size}\n`,
);
if (problems.length > 0) {
  process.stderr.write(`audit gate failed:\n  - ${problems.join('\n  - ')}\n`);
  process.exit(1);
}
process.stdout.write('audit gate passed\n');
