import { attachmentFileName, safeFileName } from '@resolve/shared';
import { describe, expect, it } from 'vitest';
import {
  IMAGE_LIMITS,
  imageDimensions,
  imageTooLarge,
  sniffAttachmentType,
} from '../../src/infra/storage/attachment-store.js';
import {
  serialiseInbound,
  storableContent,
  type InboundEmail,
} from '../../src/modules/inbound/email.js';
import { contentDisposition } from '../../src/http/file-response.js';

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

/** Header bytes of an image of `w` x `h` pixels, as each format stores them. */
const imageHeader = {
  png: (w: number, h: number) => {
    const b = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
    b.writeUInt32BE(13, 8);
    b.write('IHDR', 12, 'latin1');
    b.writeUInt32BE(w, 16);
    b.writeUInt32BE(h, 20);
    return new Uint8Array(b);
  },
  /** SOI, an APP0 segment, then a baseline SOF0 frame. */
  jpeg: (w: number, h: number) => {
    const app0 = [
      0xff,
      0xe0,
      0,
      16,
      ...Array.from(Buffer.from('JFIF\0', 'latin1')),
      ...new Array<number>(9).fill(0),
    ];
    const sof = [
      0xff,
      0xc0,
      0,
      17,
      8,
      h >> 8,
      h & 0xff,
      w >> 8,
      w & 0xff,
      3,
      ...new Array<number>(9).fill(0),
    ];
    return bytes([0xff, 0xd8], app0, sof);
  },
  webpVp8x: (w: number, h: number) => {
    const b = Buffer.alloc(30);
    b.write('RIFF', 0, 'latin1');
    b.write('WEBPVP8X', 8, 'latin1');
    b.writeUIntLE(w - 1, 24, 3);
    b.writeUIntLE(h - 1, 27, 3);
    return new Uint8Array(b);
  },
  webpVp8l: (w: number, h: number) => {
    const b = Buffer.alloc(30);
    b.write('RIFF', 0, 'latin1');
    b.write('WEBPVP8L', 8, 'latin1');
    b[20] = 0x2f;
    b.writeUInt32LE(((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14), 21);
    return new Uint8Array(b);
  },
  webpVp8: (w: number, h: number) => {
    const b = Buffer.alloc(30);
    b.write('RIFF', 0, 'latin1');
    b.write('WEBPVP8 ', 8, 'latin1');
    Buffer.from([0x9d, 0x01, 0x2a]).copy(b, 23);
    b.writeUInt16LE(w, 26);
    b.writeUInt16LE(h, 28);
    return new Uint8Array(b);
  },
};

describe('image pixel limits (ADR-0023)', () => {
  it.each([
    ['png', imageHeader.png(1920, 1080), 'image/png'],
    ['jpeg', imageHeader.jpeg(1920, 1080), 'image/jpeg'],
    ['webp (VP8X)', imageHeader.webpVp8x(1920, 1080), 'image/webp'],
    ['webp (VP8L)', imageHeader.webpVp8l(1920, 1080), 'image/webp'],
    ['webp (VP8)', imageHeader.webpVp8(1920, 1080), 'image/webp'],
  ] as const)('reads the size of a %s from its header', (_kind, data, type) => {
    expect(imageDimensions(data, type)).toEqual({ width: 1920, height: 1080 });
    expect(imageTooLarge(data, type)).toBe(false);
  });

  it('refuses images too wide, too tall or with too many pixels; allows the limits themselves', () => {
    const side = IMAGE_LIMITS.maxSide;
    expect(imageTooLarge(imageHeader.png(side + 1, 10), 'image/png')).toBe(true);
    expect(imageTooLarge(imageHeader.jpeg(10, side + 1), 'image/jpeg')).toBe(true);
    expect(imageTooLarge(imageHeader.webpVp8x(6_000, 6_000), 'image/webp')).toBe(true);
    expect(imageTooLarge(imageHeader.png(side, 1_500), 'image/png')).toBe(false);
    expect(imageTooLarge(imageHeader.png(5_000, 5_000), 'image/png')).toBe(false);
  });

  it('a header it cannot read is not refused here; PDFs are never measured', () => {
    expect(imageDimensions(bytes([0x89], 'PNG', [0x0d, 0x0a, 0x1a, 0x0a, 0, 0]), 'image/png')).toBe(
      null,
    );
    expect(imageTooLarge(bytes([0xff, 0xd8, 0xff, 0xdb, 0]), 'image/jpeg')).toBe(false);
    expect(imageTooLarge(bytes('%PDF-1.4\n'), 'application/pdf')).toBe(false);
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
