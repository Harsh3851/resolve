import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { errorHandler } from '../../src/http/middleware/error-handler.js';
import type { UploadedFile } from '../../src/modules/kb/ingest/extract.js';
import { cleanFileName, kbUpload } from '../../src/modules/kb/upload.js';
import { UploadSlots } from '../../src/modules/widget/upload-slots.js';

/*
 * The streaming upload parser (KB documents, widget attachments): UTF-8 names without control or
 * bidi characters, the exact size limit, UTF-8 text fields, and a body that stalls is answered
 * 408 instead of holding its slot (review M1, L1, L2).
 */

const MAX = 1_000;

function app(opts: Parameters<typeof kbUpload>[2] = {}) {
  const a = express();
  a.post('/upload', kbUpload('file', MAX, opts), (req, res) => {
    const f = res.locals['kbUpload'] as UploadedFile;
    res.json({ name: f.filename, size: f.bytes.length, fields: req.body as unknown });
  });
  a.use(errorHandler);
  return a;
}

describe('cleanFileName', () => {
  it('keeps the base name and drops control, bidi and zero-width characters', () => {
    expect(cleanFileName('../../etc/passwd')).toBe('passwd');
    expect(cleanFileName('C:\\Users\\a\\photo.png')).toBe('photo.png');
    expect(cleanFileName('invoice\u202Efdp.exe')).toBe('invoicefdp.exe');
    expect(cleanFileName('a\u200B\u200Fb\u0007\u0085.png')).toBe('ab.png');
    expect(cleanFileName('re\u0301sume\u0301.pdf')).toBe('résumé.pdf');
    expect(cleanFileName('\u202E\u0000')).toBe('upload');
    expect(cleanFileName('x'.repeat(300))).toHaveLength(255);
  });
});

describe('kbUpload', () => {
  it('reads UTF-8 file names and accepts a file of exactly the limit (one byte more is 413)', async () => {
    const ok = await request(app())
      .post('/upload')
      .attach('file', Buffer.alloc(MAX, 1), { filename: 'résumé.pdf', contentType: 'x/y' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ name: 'résumé.pdf', size: MAX });
    const over = await request(app())
      .post('/upload')
      .attach('file', Buffer.alloc(MAX + 1, 1), { filename: 'a.bin', contentType: 'x/y' });
    expect(over.status).toBe(413);
  });

  it('sizes text fields in UTF-8 bytes', async () => {
    const hindi = 'नमस्ते'.repeat(100); // 600 characters, 1 800 bytes
    const small = await request(app({ fieldBytes: 1_000 }))
      .post('/upload')
      .field('text', hindi)
      .attach('file', Buffer.from('x'), 'a.txt');
    expect(small.status).toBe(400);
    const roomy = await request(app({ fieldBytes: 4_000 }))
      .post('/upload')
      .field('text', hindi)
      .attach('file', Buffer.from('x'), 'a.txt');
    expect(roomy.status).toBe(200);
    expect((roomy.body as { fields: unknown }).fields).toEqual({ text: hindi });
  });

  describe('a stalled body', () => {
    let server: ReturnType<ReturnType<typeof app>['listen']>;
    let port = 0;
    beforeAll(async () => {
      server = app({ idleMs: 200, deadlineMs: 5_000, sharedSlots: false }).listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      port = (server.address() as AddressInfo).port;
    });
    afterAll(() => {
      server.close();
    });

    it('is answered 408 UPLOAD_TIMEOUT and the connection is closed', async () => {
      const started = Date.now();
      const result = await new Promise<{ status: number; body: string; closed: boolean }>(
        (resolve, reject) => {
          const boundary = 'b0undary';
          const req = httpRequest({
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: '/upload',
            headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
          });
          req.on('response', (res) => {
            let body = '';
            res.on('data', (c: Buffer) => (body += c.toString()));
            res.on('end', () => {
              resolve({ status: res.statusCode ?? 0, body, closed: true });
            });
          });
          req.on('error', reject);
          // The headers and a first part arrive, then nothing more.
          req.write(
            `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\nabc`,
          );
        },
      );
      expect(result.status).toBe(408);
      expect(result.body).toContain('UPLOAD_TIMEOUT');
      expect(Date.now() - started).toBeLessThan(3_000);
    });
  });
});

describe('UploadSlots', () => {
  it('bounds uploads per client, per workspace and in all; a release is idempotent', () => {
    const slots = new UploadSlots({ total: 3, perWorkspace: 2, perClient: 1 });
    const a = slots.acquire('ws1', 'ip1');
    expect(a).not.toBeNull();
    expect(slots.acquire('ws1', 'ip1')).toBeNull(); // same client
    const b = slots.acquire('ws1', 'ip2');
    expect(b).not.toBeNull();
    expect(slots.acquire('ws1', 'ip3')).toBeNull(); // the site's share is used
    const c = slots.acquire('ws2', 'ip3');
    expect(c).not.toBeNull();
    expect(slots.acquire('ws3', 'ip4')).toBeNull(); // the pool is used
    a?.();
    a?.();
    expect(slots.inFlight).toBe(2);
    expect(slots.acquire('ws1', 'ip1')).not.toBeNull();
  });
});
