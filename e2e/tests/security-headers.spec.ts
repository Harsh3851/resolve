import { expect, test } from '@playwright/test';

// Runs against the shipped nginx image (CI compose-smoke job, E2E_EXTERNAL=1). The Angular dev
// server does not emit production headers, so locally this suite is skipped by design.
test.skip(process.env['E2E_EXTERNAL'] !== '1', 'requires the nginx image (E2E_EXTERNAL=1)');

const REQUIRED = {
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
};

test('security headers on the SPA shell, a deep link and a hashed asset (H1)', async ({
  request,
  page,
}) => {
  await page.goto('/');
  const asset = await page.evaluate(
    () =>
      document.querySelector<HTMLScriptElement>('script[type=module]')?.getAttribute('src') ?? '',
  );
  expect(asset).toMatch(/\.js$/);
  // The src is root-absolute since deployUrl "/"; another host here would be requested silently.
  expect(asset, 'same-origin asset path').not.toMatch(/^(https?:)?\/\//i);
  const assetPath = asset.startsWith('/') ? asset : `/${asset}`;
  for (const path of ['/', '/some/deep/link', assetPath]) {
    const res = await request.get(path);
    expect(res.status(), path).toBe(200);
    const headers = res.headers();
    for (const [name, value] of Object.entries(REQUIRED))
      expect(headers[name], `${path} ${name}`).toBe(value);
    expect(headers['content-security-policy'], path).toContain("frame-ancestors 'none'");
    expect(headers['content-security-policy'], path).toContain(
      "require-trusted-types-for 'script'",
    );
    // Attachment thumbnails are blob: URLs (ADR-0022).
    expect(headers['content-security-policy'], path).toMatch(/(^|; )img-src [^;]*\bblob:/);
  }
});

test('the app renders styled with zero CSP violations (M6)', async ({ page }) => {
  const violations: string[] = [];
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      const w = window as unknown as { __csp?: string[] };
      (w.__csp ??= []).push(`${e.violatedDirective} ${e.sample}`);
    });
  });
  await page.goto('/', { waitUntil: 'networkidle' });
  violations.push(
    ...(await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? [])),
  );
  // zod's eval feature probe (`new Function("")`, caught by zod) is the only tolerated sample.
  expect(
    violations.filter((v) => !/^require-trusted-types-for Function\|\(\s*\) \{\s*\}\)$/.test(v)),
  ).toEqual([]);
  // script-src is 'self' only, so Angular critical-CSS inlining (inline onload) must stay off.
  expect(await page.locator('[onload]').count()).toBe(0);
  const media = await page.evaluate(() =>
    [...document.querySelectorAll('link[rel=stylesheet]')].map((l) => (l as HTMLLinkElement).media),
  );
  expect(media.every((m) => m === 'all' || m === '')).toBe(true);
});
