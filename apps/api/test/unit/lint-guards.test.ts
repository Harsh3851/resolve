import { fileURLToPath } from 'node:url';
import { ESLint, type Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const eslint = new ESLint({ cwd: root });

/** Lints `code` as if it lived at `file`, using only the restriction rules configured for that path. */
async function restrictionErrors(file: string, code: string): Promise<string[]> {
  const config = (await eslint.calculateConfigForFile(file)) as Linter.Config;
  const rules: Linter.RulesRecord = {};
  for (const name of ['no-restricted-imports', 'no-restricted-syntax'] as const) {
    const rule = config.rules?.[name];
    if (rule !== undefined) rules[name] = rule;
  }
  const linter = new ESLint({
    cwd: root,
    overrideConfigFile: true,
    overrideConfig: [{ files: ['**/*.ts'], languageOptions: { parser: tseslint.parser }, rules }],
  });
  const [result] = await linter.lintText(code, { filePath: file });
  return (result?.messages ?? []).map((m) => m.message);
}

const DRIVER_BYPASSES = [
  "import { MongoClient } from 'mongodb';",
  'export const all = (m: { collection: { find(): unknown } }) => m.collection.find();',
  'export const raw = (c: { db: unknown }) => c.db;',
];

describe('lint guards for tenancy bypass vectors (H4)', () => {
  it('rejects raw driver access in feature modules', async () => {
    for (const code of DRIVER_BYPASSES) {
      const errors = await restrictionErrors('apps/api/src/modules/tickets/repository.ts', code);
      expect(errors.join('\n'), code).toMatch(/ADR-0007/);
    }
  });

  it('allows it inside the audited infra layer', async () => {
    for (const code of DRIVER_BYPASSES) {
      expect(await restrictionErrors('apps/api/src/infra/mongo/connection.ts', code)).toEqual([]);
    }
  });
});

describe('lint guards for Angular 19 advisories (H3 / ADR-0015)', () => {
  const file = 'apps/web/src/app/features/x/x.component.ts';
  it.each([
    "import { formatDate } from '@angular/common';",
    "import { withXsrfConfiguration } from '@angular/common/http';",
    "import { provideClientHydration } from '@angular/platform-browser';",
    "import { CommonEngine } from '@angular/ssr/node';",
    'export const f = (s: { bypassSecurityTrustHtml(v: string): unknown }) => s.bypassSecurityTrustHtml("x");',
    'export const g = (el: HTMLElement) => { el.innerHTML = "<b>x</b>"; };',
    'export const h = (el: HTMLElement) => el.insertAdjacentHTML("beforeend", "x");',
    'document.write("x");',
  ])('rejects %s', async (code) => {
    expect((await restrictionErrors(file, code)).join('\n')).toMatch(/ADR-0015/);
  });
});
