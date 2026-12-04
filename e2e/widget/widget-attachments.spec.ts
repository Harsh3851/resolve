import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, expect, test, type Locator, type Page } from '@playwright/test';
import { randomIp } from '../tests/support/identity.js';
import { gradientPng } from '../tests/support/png.js';
import { API_URL, DEMO_URL, demoUrl, enableWidget, trackErrors } from './support/widget-host.js';

// ADR-0023: files in the widget on a third-party page with a strict CSP. A picked file waits in
// the composer, images become thumbnails fetched with the visitor token (blob: URLs), open in a
// viewer inside the panel and download; PDFs are chips. A host page whose CSP has no blob: still
// gets every file, as chips.

const SHOT = gradientPng(640, 400);
const PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
);

/**
 * A visitor's page with its own client address (the API trusts the proxy header in this suite):
 * the per-IP upload allowance (5 files in ten minutes) would otherwise be shared by every test.
 * Added by routing, not extraHTTPHeaders, which would turn every API call into a CORS preflight
 * the API refuses.
 */
async function visitorPage(
  browser: Browser,
  viewport = { width: 1280, height: 860 },
): Promise<Page> {
  const page = await (await browser.newContext({ viewport })).newPage();
  const ip = randomIp();
  await page.route(
    (url) => url.origin === new URL(API_URL).origin,
    (route) => route.continue({ headers: { ...route.request().headers(), 'x-forwarded-for': ip } }),
  );
  return page;
}

/** Records the host page's CSP violations in window.__csp. */
async function recordCsp(page: Page): Promise<void> {
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      const w = window as unknown as { __csp?: string[] };
      (w.__csp ??= []).push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
}

const cspViolations = (page: Page) =>
  page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []);

const naturalWidth = (img: Locator) => img.evaluate((el) => (el as HTMLImageElement).naturalWidth);

/** Opens the widget and starts a conversation with one text message. */
async function startChat(page: Page, key: string, query = ''): Promise<Locator> {
  await page.goto(`${demoUrl(key)}${query}`);
  const widget = page.locator('resolve-chat-widget');
  await widget.getByRole('button', { name: 'Open support chat' }).click();
  await widget.getByRole('textbox', { name: 'How can we help?' }).fill('The checkout fails');
  await widget.getByRole('button', { name: 'Send' }).click();
  await expect(widget.getByRole('log', { name: 'Acme help' })).toContainText('The checkout fails');
  return widget;
}

/** Stages a file through the attach button's hidden input. */
async function pick(widget: Locator, name: string, mimeType: string, buffer: Buffer) {
  await widget.locator('input[type="file"]').setInputFiles({ name, mimeType, buffer });
  await expect(widget.getByTestId('staged-file')).toContainText(name);
}

async function savedBytes(page: Page, click: () => Promise<void>): Promise<Buffer> {
  const [download] = await Promise.all([page.waitForEvent('download'), click()]);
  return readFile(await download.path());
}

test('files in the widget: staged preview, thumbnails, the viewer and downloads under a strict host CSP', async ({
  browser,
}) => {
  const { key } = await enableWidget(new URL(DEMO_URL).origin, 'Files Desk');
  const page = await visitorPage(browser);
  await recordCsp(page);
  const errors = trackErrors(page);
  const widget = await startChat(page, key);
  const log = widget.getByRole('log', { name: 'Acme help' });

  await test.step('a picked image waits in the composer with its thumbnail and a remove button', async () => {
    await pick(widget, 'checkout-error.png', 'image/png', SHOT);
    const staged = widget.getByTestId('staged-file');
    await expect(staged).toContainText(`Image · ${String(Math.round(SHOT.length / 1024))} KB`);
    await expect.poll(() => naturalWidth(staged.locator('img'))).toBe(640);
    await expect(staged.getByRole('button', { name: 'Remove checkout-error.png' })).toBeVisible();
    // Nothing is sent before Send.
    await expect(log.getByTestId('file-card')).toHaveCount(0);
    await staged.getByRole('button', { name: 'Remove checkout-error.png' }).click();
    await expect(staged).toBeHidden();
    await expect(widget.getByRole('button', { name: 'Attach an image or PDF' })).toBeFocused();
  });

  await test.step('sent without a caption: a thumbnail only, no text bubble', async () => {
    await pick(widget, 'checkout-error.png', 'image/png', SHOT);
    await widget.getByRole('button', { name: 'Send' }).click();
    await expect(widget.getByTestId('staged-file')).toBeHidden();
    const thumb = log.getByTestId('file-thumb-img');
    await expect(thumb).toHaveCount(1);
    await expect.poll(() => naturalWidth(thumb)).toBe(640);
    const box = await thumb.boundingBox();
    expect(Math.round(box?.width ?? 0)).toBe(240);
    expect(Math.round(box?.height ?? 0)).toBe(150);
    await expect(log).not.toContainText('Attached');
    await expect(log.locator('.msg.visitor').last()).toHaveClass(/files-only/);
  });

  await test.step('a PDF with a caption, sent with Enter: a chip and the caption', async () => {
    await pick(widget, 'invoice-4411.pdf', 'application/pdf', PDF);
    await widget.getByRole('textbox', { name: 'Message' }).fill('Here is the invoice');
    await widget.getByRole('textbox', { name: 'Message' }).press('Enter');
    const chip = log.getByTestId('file-chip');
    await expect(chip).toContainText('invoice-4411.pdf');
    await expect(chip).toContainText('PDF ·');
    await expect(log).toContainText('Here is the invoice');
    const bytes = await savedBytes(page, () =>
      chip.getByRole('button', { name: 'Download invoice-4411.pdf' }).click(),
    );
    expect(bytes.equals(PDF)).toBe(true);
  });

  await test.step('the viewer: a modal over the panel, focus kept inside, download, Escape returns', async () => {
    const open = log.getByRole('button', { name: 'View image checkout-error.png' });
    await expect(open).toBeEnabled();
    await open.click();
    const viewer = widget.getByRole('dialog', { name: 'checkout-error.png' });
    await expect(viewer).toBeVisible();
    await expect(viewer.getByRole('button', { name: 'Close image' })).toBeFocused();
    await expect.poll(() => naturalWidth(viewer.getByTestId('viewer-image'))).toBe(640);
    await page.keyboard.press('Tab');
    await expect(viewer.getByRole('button', { name: 'Download' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(viewer.getByRole('button', { name: 'Close image' })).toBeFocused();
    const bytes = await savedBytes(page, () =>
      viewer.getByRole('button', { name: 'Download' }).click(),
    );
    expect(bytes.equals(SHOT)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(viewer).toBeHidden();
    await expect(open).toBeFocused();
    // Escape closed the viewer, not the chat.
    await expect(log).toBeVisible();
  });

  await test.step('after a reload the files come back through the visitor route', async () => {
    await page.reload();
    await widget.getByRole('button', { name: 'Open support chat' }).click();
    const thumb = log.getByTestId('file-thumb-img');
    await expect.poll(() => naturalWidth(thumb)).toBe(640);
    await expect(log.getByTestId('file-chip')).toContainText('invoice-4411.pdf');
  });

  await test.step('375 px: no sideways scroll, no serious axe violations with the viewer open or closed', async () => {
    await page.setViewportSize({ width: 375, height: 812 });
    const overflow = await log.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    const axe = async () => {
      const results = await new AxeBuilder({ page }).include('resolve-chat-widget').analyze();
      return results.violations
        .filter((v) => v.impact === 'serious' || v.impact === 'critical')
        .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join('; ')}`);
    };
    expect(await axe()).toEqual([]);
    await log.getByRole('button', { name: 'View image checkout-error.png' }).click();
    const viewer = widget.getByRole('dialog', { name: 'checkout-error.png' });
    const stage = await viewer.getByTestId('viewer-image').boundingBox();
    expect(stage?.width ?? 999).toBeLessThanOrEqual(375);
    expect(await axe()).toEqual([]);
    await viewer.getByRole('button', { name: 'Close image' }).click();
    await expect(viewer).toBeHidden();
  });

  expect(await cspViolations(page)).toEqual([]);
  expect(errors).toEqual([]);
});

test('a host page whose CSP has no blob: images still gets every file, as chips that download', async ({
  browser,
}) => {
  const { key } = await enableWidget(new URL(DEMO_URL).origin, 'Strict Host Desk');
  const page = await visitorPage(browser);
  const widget = await startChat(page, key, '&noblob=1');
  const log = widget.getByRole('log', { name: 'Acme help' });
  await pick(widget, 'checkout-error.png', 'image/png', SHOT);
  // The staged preview falls back to the type glyph.
  await expect(widget.getByTestId('staged-file').locator('.file-glyph')).toBeVisible();
  await widget.getByRole('button', { name: 'Send' }).click();
  const chip = log.getByTestId('file-chip');
  await expect(chip).toContainText('checkout-error.png');
  await expect(log.getByTestId('file-card')).toHaveCount(0);
  const bytes = await savedBytes(page, () =>
    chip.getByRole('button', { name: 'Download checkout-error.png' }).click(),
  );
  expect(bytes.equals(SHOT)).toBe(true);
});

/*
 * Screenshots for docs/screenshots/attachments (opt-in: DOCS_SCREENSHOTS=1): the conversation
 * with a staged file, and the viewer, at desktop width and 375 px, light and dark.
 */
test.describe('widget attachment screenshots', () => {
  test.skip(process.env['DOCS_SCREENSHOTS'] !== '1', 'opt-in: DOCS_SCREENSHOTS=1');
  const dir = fileURLToPath(new URL('../../docs/screenshots/attachments', import.meta.url));

  for (const theme of ['light', 'dark'] as const) {
    for (const [label, viewport] of [
      ['desktop', { width: 1280, height: 860 }],
      ['mobile-375', { width: 375, height: 812 }],
    ] as const) {
      test(`${label} ${theme}`, async ({ browser }) => {
        const { key } = await enableWidget(new URL(DEMO_URL).origin, 'Shots Desk');
        const page = await visitorPage(browser, viewport);
        await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
        const widget = await startChat(page, key);
        const log = widget.getByRole('log', { name: 'Acme help' });
        await pick(widget, 'checkout-error.png', 'image/png', SHOT);
        await widget.getByRole('textbox', { name: 'Message' }).fill('This is what I see');
        await widget.getByRole('button', { name: 'Send' }).click();
        await expect.poll(() => naturalWidth(log.getByTestId('file-thumb-img'))).toBe(640);
        await pick(widget, 'invoice-4411.pdf', 'application/pdf', PDF);
        await widget.getByRole('button', { name: 'Send' }).click();
        await expect(log.getByTestId('file-chip')).toBeVisible();
        await pick(widget, 'second-screen.png', 'image/png', gradientPng(360, 720));
        const panel = widget.locator('.panel');
        await (label === 'desktop' ? panel : page).screenshot({
          path: `${dir}/widget-thread-${label}-${theme}.png`,
        });
        await log.getByRole('button', { name: 'View image checkout-error.png' }).click();
        await expect
          .poll(() => naturalWidth(widget.getByRole('dialog').getByTestId('viewer-image')))
          .toBe(640);
        await (label === 'desktop' ? panel : page).screenshot({
          path: `${dir}/widget-viewer-${label}-${theme}.png`,
        });
      });
    }
  }
});
