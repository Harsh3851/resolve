import AxeBuilder from '@axe-core/playwright';
import type { Locator } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { anonymousTest as test, expect } from './support/fixtures.js';
import { EXTERNAL, expectNoHorizontalScroll, freshPreferences } from './support/app.js';
import { createAccount, randomIp, signIn } from './support/identity.js';
import { gradientPng } from './support/png.js';
import { applyProductionHeaders, cspViolations } from './support/production-headers.js';
import { bearer, openDesk } from './support/ticketing.js';

// Attachment content on the real API and dashboard (ADR-0022, ADR-0023): a visitor sends images
// and a PDF from the chat widget; the agent sees thumbnails (blob: URLs) under the PRODUCTION
// CSP, opens the full-size viewer and downloads files. The dev server sends no CSP, which is how
// an `img-src` without blob: once broke every preview in production while this suite passed.

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const SHOP = 'https://shop.e2e.example';
const PNG = gradientPng(640, 400);
/** A portrait phone screenshot shape. */
const TALL = gradientPng(360, 720);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n');

test.describe.configure({ timeout: 90_000 });
test.beforeEach(async ({ page }) => {
  await freshPreferences(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
});

/** The image actually decoded (a CSP-blocked blob: image has naturalWidth 0). */
const decodedWidth = (img: Locator) =>
  img.evaluate((el: HTMLImageElement) => (el.complete ? el.naturalWidth : 0));

test('a visitor attaches images and a PDF; the agent previews, views and downloads them', async ({
  page,
}) => {
  const owner = await createAccount({ workspaceName: 'Files Desk' });
  const desk = await openDesk(owner);
  const ws = `/api/v1/workspaces/${desk.workspaceId}`;
  const enabled = await desk.api.patch(`${ws}/widget`, {
    headers: bearer(desk),
    data: { enabled: true, allowedOrigins: [SHOP] },
  });
  expect(enabled.status(), await enabled.text()).toBe(200);
  const { publicKey } = (await enabled.json()) as { publicKey: string };
  const ip = randomIp();
  const session = await desk.api.post('/api/v1/widget/sessions', {
    headers: { Origin: SHOP, 'X-Forwarded-For': ip },
    data: { key: publicKey },
  });
  expect(session.status(), await session.text()).toBe(201);
  const { token } = (await session.json()) as { token: string };
  const visitor = { Authorization: `Bearer ${token}`, Origin: SHOP, 'X-Forwarded-For': ip };

  const image = await desk.api.post('/api/v1/widget/attachments', {
    headers: visitor,
    multipart: {
      text: 'The checkout shows this error',
      file: { name: 'checkout-error.png', mimeType: 'image/png', buffer: PNG },
    },
  });
  expect(image.status(), await image.text()).toBe(201);
  // Without a caption: the file is the whole message (no invented "Attached ..." text).
  const bare = await desk.api.post('/api/v1/widget/attachments', {
    headers: visitor,
    multipart: {
      file: { name: 'Screenshot from 2026-12-03 22-29-10.png', mimeType: 'image/png', buffer: PNG },
    },
  });
  expect(bare.status(), await bare.text()).toBe(201);
  expect(((await bare.json()) as { message: { text: string } }).message.text).toBe('');
  const pdf = await desk.api.post('/api/v1/widget/attachments', {
    headers: visitor,
    multipart: { file: { name: 'invoice.pdf', mimeType: 'application/pdf', buffer: PDF } },
  });
  expect(pdf.status(), await pdf.text()).toBe(201);
  // An HTML page dressed as an image is refused by its bytes.
  const spoof = await desk.api.post('/api/v1/widget/attachments', {
    headers: visitor,
    multipart: {
      file: { name: 'cat.png', mimeType: 'image/png', buffer: Buffer.from('<html></html>') },
    },
  });
  expect(spoof.status()).toBe(415);

  const list = await desk.api.get(`${ws}/tickets?channel=widget`, { headers: bearer(desk) });
  const ticketId = ((await list.json()) as { tickets: { id: string }[] }).tickets[0]?.id ?? '';
  expect(ticketId).not.toBe('');

  // Every page of the dashboard from here on is served with the production headers.
  await applyProductionHeaders(page, new URL(test.info().project.use.baseURL ?? '').origin);
  await signIn(page, owner);
  await page.goto(`/tickets/${ticketId}`);
  await expect(page.getByTestId('message-attachments')).toHaveCount(3);

  const previews = page.getByTestId('attachment-preview');
  await test.step('thumbnails decode under the production CSP (img-src blob:)', async () => {
    await expect(previews).toHaveCount(2);
    for (const preview of await previews.all()) {
      await expect(preview).toHaveAttribute('src', /^blob:/);
      await expect.poll(() => decodedWidth(preview)).toBe(640);
    }
    await expect(previews.first()).toHaveAttribute('alt', 'Preview of checkout-error.png');
    // Real aspect ratio inside 240 x 180: 640 x 400 shows at 240 x 150.
    const box = await previews.first().boundingBox();
    expect(Math.round(box?.width ?? 0)).toBe(240);
    expect(Math.round(box?.height ?? 0)).toBe(150);
    expect((await cspViolations(page)).filter((v) => v.startsWith('img-src'))).toEqual([]);
  });

  await test.step('a message that is only a file shows no text bubble', async () => {
    const bareMessage = page
      .getByTestId('thread-message')
      .filter({ has: page.getByText('Screenshot from 2026-12-03 22-29-10.png') });
    await expect(bareMessage.getByTestId('message-text')).toHaveCount(0);
    await expect(page.getByText('Attached Screenshot')).toHaveCount(0);
    const captioned = page
      .getByTestId('thread-message')
      .filter({ has: page.getByText('checkout-error.png') });
    await expect(captioned.getByTestId('message-text')).toHaveText('The checkout shows this error');
  });

  await test.step('the viewer opens full size, traps focus, downloads, and Esc returns focus', async () => {
    const open = page.getByRole('button', { name: 'View image checkout-error.png' });
    await open.click();
    const dialog = page.getByRole('dialog', { name: 'Image checkout-error.png' });
    await expect(dialog).toBeVisible();
    const full = dialog.getByRole('img', { name: 'checkout-error.png' });
    await expect.poll(() => decodedWidth(full)).toBe(640);
    await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused();
    for (let i = 0; i < 6; i++) await page.keyboard.press('Tab');
    expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true);
    await dialog.getByRole('button', { name: 'Actual size' }).click();
    await expect(dialog.getByRole('button', { name: 'Fit to screen' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const pending = page.waitForEvent('download');
    await dialog.getByRole('button', { name: 'Download' }).click();
    expect((await pending).suggestedFilename()).toBe('checkout-error.png');
    // The zoom button's hover tooltip may still be open: Esc dismisses a tooltip before the
    // dialog (Material overlays, WCAG 1.4.13), so let it go first.
    await page.mouse.move(0, 0);
    await expect(page.locator('.mat-mdc-tooltip')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(open).toBeFocused();
  });

  await test.step('the PDF is a file card whose download saves the exact file', async () => {
    const card = page.getByTestId('attachment-file').filter({ hasText: 'invoice.pdf' });
    await expect(card).toContainText('PDF');
    const pending = page.waitForEvent('download');
    await card.getByRole('button', { name: 'Download invoice.pdf' }).click();
    const download = await pending;
    expect(download.suggestedFilename()).toBe('invoice.pdf');
    const path = await download.path();
    const { readFile } = await import('node:fs/promises');
    expect(Buffer.compare(await readFile(path), PDF)).toBe(0);
  });

  await test.step('accessible and no horizontal scroll at 375 px, viewer included', async () => {
    const axe = await new AxeBuilder({ page }).withTags(TAGS).include('main').analyze();
    expect(axe.violations.map((v) => v.id)).toEqual([]);
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(previews.first()).toBeVisible();
    await expectNoHorizontalScroll(page);
    await page.getByRole('button', { name: 'View image checkout-error.png' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    const box = await dialog.boundingBox();
    expect(box?.width ?? 999).toBeLessThanOrEqual(375);
    const dialogAxe = await new AxeBuilder({ page })
      .withTags(TAGS)
      .include('mat-dialog-container')
      .analyze();
    expect(dialogAxe.violations.map((v) => v.id)).toEqual([]);
    await page.keyboard.press('Escape');
  });
});

/** A widget conversation whose visitor sent `files` (each with an optional caption). */
async function widgetTicketWithFiles(
  workspaceName: string,
  files: { name: string; type: string; buffer: Buffer; text?: string }[],
) {
  const owner = await createAccount({ workspaceName });
  const desk = await openDesk(owner);
  const ws = `/api/v1/workspaces/${desk.workspaceId}`;
  const enabled = await desk.api.patch(`${ws}/widget`, {
    headers: bearer(desk),
    data: { enabled: true, allowedOrigins: [SHOP] },
  });
  expect(enabled.status(), await enabled.text()).toBe(200);
  const { publicKey } = (await enabled.json()) as { publicKey: string };
  const ip = randomIp();
  const session = await desk.api.post('/api/v1/widget/sessions', {
    headers: { Origin: SHOP, 'X-Forwarded-For': ip },
    data: { key: publicKey },
  });
  const { token } = (await session.json()) as { token: string };
  for (const f of files) {
    const sent = await desk.api.post('/api/v1/widget/attachments', {
      headers: { Authorization: `Bearer ${token}`, Origin: SHOP, 'X-Forwarded-For': ip },
      multipart: {
        ...(f.text ? { text: f.text } : {}),
        file: { name: f.name, mimeType: f.type, buffer: f.buffer },
      },
    });
    expect(sent.status(), await sent.text()).toBe(201);
  }
  const list = await desk.api.get(`${ws}/tickets?channel=widget`, { headers: bearer(desk) });
  const ticketId = ((await list.json()) as { tickets: { id: string }[] }).tickets[0]?.id ?? '';
  expect(ticketId).not.toBe('');
  return { owner, ticketId };
}

test('a preview the page may not show falls back to a file card with a working download', async ({
  page,
}) => {
  const { owner, ticketId } = await widgetTicketWithFiles('Fallback Desk', [
    { name: 'blocked.png', type: 'image/png', buffer: PNG },
  ]);

  // The CSP this page shipped with before the fix: blob: images are refused.
  const origin = new URL(test.info().project.use.baseURL ?? '').origin;
  await page.route(
    (url) => url.origin === origin,
    async (route) => {
      if (route.request().resourceType() !== 'document') {
        await route.fallback();
        return;
      }
      const response = await route.fetch();
      await route.fulfill({
        response,
        headers: { ...response.headers(), 'content-security-policy': "img-src 'self' data:" },
      });
    },
  );
  await signIn(page, owner);
  await page.goto(`/tickets/${ticketId}`);
  const card = page.getByTestId('attachment-file').filter({ hasText: 'blocked.png' });
  await expect(card).toBeVisible();
  await expect(page.getByTestId('attachment-preview')).toHaveCount(0);
  await expect(page.getByText('Preview of blocked.png')).toHaveCount(0);
  const pending = page.waitForEvent('download');
  await card.getByRole('button', { name: 'Download blocked.png' }).click();
  expect((await pending).suggestedFilename()).toBe('blocked.png');
});

// Review screenshots of the thumbnails and the viewer (desktop and 375 px, light and dark), under
// the production headers. Opt-in: DOCS_SCREENSHOTS=1 npm run e2e -- attachments
test.describe('attachment screenshots', () => {
  test.skip(process.env['DOCS_SCREENSHOTS'] !== '1' || EXTERNAL, 'set DOCS_SCREENSHOTS=1');
  const OUT = fileURLToPath(new URL('../../docs/screenshots/attachments/', import.meta.url));
  for (const theme of ['light', 'dark'] as const) {
    for (const size of [
      { label: 'desktop', width: 1440, height: 900 },
      { label: 'mobile-375', width: 375, height: 812 },
    ]) {
      test(`agent thumbnails and viewer ${size.label} ${theme}`, async ({ page }) => {
        const { owner, ticketId } = await widgetTicketWithFiles(`Shots ${theme}`, [
          {
            name: 'checkout-error.png',
            type: 'image/png',
            buffer: PNG,
            text: 'The checkout shows this error',
          },
          { name: 'Screenshot from 2026-12-03 22-29-10.png', type: 'image/png', buffer: TALL },
          { name: 'invoice-2026-12.pdf', type: 'application/pdf', buffer: PDF },
        ]);
        // The beforeEach cleared the stored preferences: the theme follows the system scheme.
        await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
        await page.setViewportSize({ width: size.width, height: size.height });
        await applyProductionHeaders(page, new URL(test.info().project.use.baseURL ?? '').origin);
        await signIn(page, owner);
        await page.goto(`/tickets/${ticketId}`);
        const previews = page.getByTestId('attachment-preview');
        await expect(previews).toHaveCount(2);
        for (const p of await previews.all())
          await expect.poll(() => decodedWidth(p)).toBeGreaterThan(0);
        await page.getByTestId('attachment-file').last().scrollIntoViewIfNeeded();
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({
          path: `${OUT}agent-thread-${size.label}-${theme}.png`,
          animations: 'disabled',
        });
        await page.getByRole('button', { name: 'View image checkout-error.png' }).click();
        await expect(page.getByRole('dialog')).toBeVisible();
        await page.waitForTimeout(300);
        await page.screenshot({
          path: `${OUT}agent-viewer-${size.label}-${theme}.png`,
          animations: 'disabled',
        });
      });
    }
  }
});
