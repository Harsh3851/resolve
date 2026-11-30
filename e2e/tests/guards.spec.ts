import { expect, test } from '@playwright/test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

// Static guards over the web source (no browser). Phase 3 web review H1: a native select
// whose (change) saves, filters or navigates acts on every arrow key on Windows/Linux. Such
// selects must use <rs-commit-select>; a raw <select> may only edit local form state and must
// say so with `data-local-state` (a Save/submit button then applies it).

const WEB_SRC = fileURLToPath(new URL('../../apps/web/src/app', import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.(html|ts)$/.test(name) && !name.endsWith('.spec.ts') ? [path] : [];
  });
}

test('every select that acts on change confirms first (rs-commit-select or data-local-state)', () => {
  const offenders: string[] = [];
  for (const file of files(WEB_SRC)) {
    if (file.endsWith('commit-select.component.ts')) continue;
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/<select\b[^>]*>/gs)) {
      const tag = match[0];
      const acts = /\((change|input|ngModelChange)\)=/.test(tag);
      if (acts && !/\bdata-local-state\b/.test(tag)) {
        const line = source.slice(0, match.index).split('\n').length;
        offenders.push(`${relative(WEB_SRC, file)}:${line}`);
      }
    }
  }
  expect(offenders, 'use <rs-commit-select> (or mark a form-only select data-local-state)').toEqual(
    [],
  );
});
