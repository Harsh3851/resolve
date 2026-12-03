import AxeBuilder from '@axe-core/playwright';
import { anonymousTest as test, expect } from './support/fixtures.js';
import { expectNoHorizontalScroll, freshPreferences } from './support/app.js';
import { createAccount, randomIp, signIn } from './support/identity.js';
import { bearer, openDesk } from './support/ticketing.js';

// Attachment content on the real API and dashboard (T4 task 3, ADR-0022): a visitor sends an
// image and a PDF from the chat widget; the agent sees a thumbnail (blob: URL) and downloads files.

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const SHOP = 'https://shop.e2e.example';
/** A valid 1x1 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
  'base64',
);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n');

test.describe.configure({ timeout: 90_000 });
test.beforeEach(async ({ page }) => {
  await freshPreferences(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
});

test('a visitor attaches an image and a PDF; the agent previews and downloads them', async ({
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

  await signIn(page, owner);
  await page.goto(`/tickets/${ticketId}`);
  const files = page.getByTestId('message-attachments');
  await expect(files).toHaveCount(2);

  await test.step('the image has a thumbnail from a blob: URL and a download button', async () => {
    const preview = page.getByTestId('attachment-preview');
    await expect(preview).toHaveCount(1);
    await expect(preview).toHaveAttribute('src', /^blob:/);
    await expect(preview).toHaveAttribute('alt', 'Preview of checkout-error.png');
    await expect.poll(() => preview.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
  });

  await test.step('downloads save the exact file under its name', async () => {
    const pending = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download invoice.pdf' }).click();
    const download = await pending;
    expect(download.suggestedFilename()).toBe('invoice.pdf');
    const path = await download.path();
    const { readFile } = await import('node:fs/promises');
    expect(Buffer.compare(await readFile(path), PDF)).toBe(0);
  });

  await test.step('accessible and no horizontal scroll at 375 px', async () => {
    const axe = await new AxeBuilder({ page }).withTags(TAGS).include('main').analyze();
    expect(axe.violations.map((v) => v.id)).toEqual([]);
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(page.getByTestId('attachment-preview')).toBeVisible();
    await expectNoHorizontalScroll(page);
  });
});
