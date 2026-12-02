import { attachmentFileName, safeFileName } from '@resolve/shared';
import { describe, expect, it } from 'vitest';
import { sniffAttachmentType } from '../../src/infra/storage/attachment-store.js';
import {
  serialiseInbound,
  storableContent,
  type InboundEmail,
} from '../../src/modules/inbound/email.js';
import { contentDisposition } from '../../src/modules/tickets/router.js';

/*
 * Attachment content (ADR-0022): the type comes from the bytes alone, download names cannot break
 * out of the header, and file bytes never travel into the quarantine copy of a mail.
 */

const bytes = (...parts: (string | number[])[]) =>
  new Uint8Array(
    parts.flatMap((p) => (typeof p === 'string' ? Array.from(Buffer.from(p, 'latin1')) : p)),
  );

describe('sniffAttachmentType', () => {
  it.each([
    ['png', bytes([0x89], 'PNG', [0x0d, 0x0a, 0x1a, 0x0a, 0, 0]), 'image/png'],
    ['jpeg', bytes([0xff, 0xd8, 0xff, 0xdb, 0]), 'image/jpeg'],
    ['webp', bytes('RIFF', [1, 2, 3, 4], 'WEBPVP8 '), 'image/webp'],
    ['pdf', bytes('%PDF-1.4\n'), 'application/pdf'],
  ])('recognises %s by its magic bytes', (_kind, data, type) => {
    expect(sniffAttachmentType(data)).toBe(type);
  });

  it.each([
    ['HTML named like an image', bytes('<html><img src=x onerror=alert(1)>')],
    ['SVG', bytes('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>')],
    ['a RIFF that is not WebP (WAV)', bytes('RIFF', [1, 2, 3, 4], 'WAVEfmt ')],
    ['a truncated PNG signature', bytes([0x89], 'PNG')],
    ['a PDF marker not at the start', bytes(' %PDF-1.4')],
    ['nothing', new Uint8Array()],
    [
      'a PNG signature followed by a page (polyglot)',
      bytes([0x89], 'PNG', [0x0d, 0x0a, 0x1a, 0x0a], '<html><script>alert(1)</script>'),
    ],
    ['a JPEG signature followed by SVG', bytes([0xff, 0xd8, 0xff, 0xe0], '<svg onload=alert(1)>')],
  ])('refuses %s', (_label, data) => {
    expect(sniffAttachmentType(data)).toBeNull();
  });
});

describe('file names (review M2)', () => {
  it('always ends in an extension that matches the verified type', () => {
    expect(attachmentFileName('receipt.html', 'image/png')).toBe('receipt.png');
    expect(attachmentFileName('invoice.html', 'application/pdf')).toBe('invoice.pdf');
    expect(attachmentFileName('scan.txt', 'image/jpeg')).toBe('scan.jpg');
    expect(attachmentFileName('photo.JPEG', 'image/jpeg')).toBe('photo.JPEG');
    expect(attachmentFileName('no-extension', 'image/webp')).toBe('no-extension.webp');
    expect(attachmentFileName('.htaccess', 'image/png')).toBe('.htaccess.png');
    expect(attachmentFileName('dots...', 'application/pdf')).toBe('dots.pdf');
  });

  it('drops folders, control and bidi characters before choosing the extension', () => {
    // U+202E makes "invoice\u202Efdp.exe" display as "invoiceexe.pdf".
    expect(attachmentFileName('invoice\u202Efdp.exe', 'application/pdf')).toBe('invoicefdp.pdf');
    expect(attachmentFileName('../../x\u0000.png', 'image/png')).toBe('x.png');
    expect(safeFileName('a\u200Bb\u2066c\u0085.pdf')).toBe('abc.pdf');
    expect(safeFileName('\u202E')).toBe('attachment');
  });
});

describe('contentDisposition', () => {
  it('keeps quotes, backslashes, line breaks and non-ASCII out of the plain filename', () => {
    const h = contentDisposition('attachment', 'a"b\\c\r\nSet-Cookie: x=1 é.png');
    expect(h).not.toMatch(/[\r\n]/);
    expect(h).toMatch(/^attachment; filename="a_b_c__Set-Cookie: x=1 _.png"; filename\*=UTF-8''/);
    expect(h).toContain("filename*=UTF-8''a%22b%5Cc%0D%0ASet-Cookie%3A%20x%3D1%20%C3%A9.png");
  });

  it("percent-encodes the characters RFC 5987 does not allow (' ( ) *)", () => {
    expect(contentDisposition('inline', "it's (1)*.png")).toBe(
      `inline; filename="it's (1)*.png"; filename*=UTF-8''it%27s%20%281%29%2A.png`,
    );
  });
});

describe('inbound attachment bytes', () => {
  it('keeps bytes only for files small enough to store', () => {
    expect(storableContent(new Uint8Array(10))).toHaveLength(10);
    expect(storableContent(new Uint8Array(0))).toBeUndefined();
    expect(storableContent(new Uint8Array(2 * 1024 * 1024 + 1))).toBeUndefined();
  });

  it('never copies file bytes into the quarantine copy of a mail', () => {
    const email: InboundEmail = {
      provider: 'postmark',
      messageId: 'm@x',
      inReplyTo: null,
      references: [],
      from: { address: 'a@x.example', name: null },
      to: [],
      cc: [],
      deliveredTo: [],
      subject: 's',
      text: 't',
      html: null,
      attachments: [
        { name: 'a.png', size: 3, contentType: 'image/png', sha256: 'h', content: bytes('abc') },
      ],
      attachmentsOmitted: 0,
      headers: new Map(),
    };
    const json = serialiseInbound(email, 100_000);
    expect(json).not.toBeNull();
    const parsed = JSON.parse(json ?? '{}') as { attachments: Record<string, unknown>[] };
    expect(parsed.attachments).toEqual([
      { name: 'a.png', size: 3, contentType: 'image/png', sha256: 'h' },
    ]);
  });
});
