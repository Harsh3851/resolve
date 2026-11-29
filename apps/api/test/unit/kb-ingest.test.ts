import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  detectSourceType,
  extractDocument,
  extractPdf,
  FileRejectedError,
} from '../../src/modules/kb/ingest/extract.js';
import {
  htmlToMarkdown,
  isSafeUrl,
  normaliseText,
  sanitiseMarkdown,
} from '../../src/modules/kb/ingest/normalise.js';
import { makePdf } from '../helpers/kb-harness.js';

const file = (filename: string, content: string | Buffer, mimeType = '') => ({
  filename,
  mimeType,
  bytes: typeof content === 'string' ? Buffer.from(content) : content,
});

async function reason(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof FileRejectedError) return err.reason;
    throw err;
  }
  return 'accepted';
}

describe('normaliseText', () => {
  it('normalises to NFC, LF, no invisible/control characters, one blank line max', () => {
    const input = 'Café\r\nline​ two‮\u0007\t\n\n\n\nend  ';
    expect(normaliseText(input)).toBe('Café\nline two    \n\nend'.replace('    \n', '\n'));
  });
});

describe('isSafeUrl', () => {
  it.each([
    ['https://example.com', true],
    ['/relative/path', true],
    ['#anchor', true],
    ['mailto:help@example.com', true],
    ['javascript:alert(1)', false],
    ['JAVASCRIPT:alert(1)', false],
    [' java\tscript:alert(1)', false],
    ['jav&#x61;script:alert(1)', false],
    ['javascript&colon;alert(1)', false],
    ['data:text/html;base64,PHNjcmlwdD4=', false],
    ['vbscript:msgbox', false],
  ])('%s -> %s', (url, safe) => {
    expect(isSafeUrl(url)).toBe(safe);
  });
});

describe('sanitiseMarkdown', () => {
  it('removes active HTML with its content and keeps the text of other tags', () => {
    const out = sanitiseMarkdown(
      'a <script>x()</script>b <style>p{}</style>c <iframe src=//e></iframe>d <b onclick="x()">bold</b> <!-- hidden --> e',
    );
    expect(out).toBe('a b c d bold  e');
  });

  it('neutralises unsafe link, image, autolink and reference URLs but keeps safe ones', () => {
    const out = sanitiseMarkdown(
      '[x](javascript:alert(1)) ![i](data:image/png;base64,iVBORw0KGgo=) [ok](https://a.b/c_(d)) <https://safe.example> <javascript:bad>\n\n[r]: vbscript:x',
    );
    expect(out).toContain('[x](#)');
    expect(out).toContain('![i](#)');
    expect(out).toContain('[ok](https://a.b/c_(d))');
    expect(out).toContain('<https://safe.example>');
    expect(out).toContain('[r]: #');
    expect(out).not.toMatch(/javascript|vbscript|data:/);
  });

  it('leaves fenced and inline code untouched', () => {
    const md = '```html\n<script>alert(1)</script>\n```\n\nUse `<img onerror=x>` carefully.';
    expect(sanitiseMarkdown(md)).toBe(md);
  });

  it('drops an unclosed script tag and everything after it', () => {
    expect(sanitiseMarkdown('safe <script>evil(); more text')).toBe('safe');
  });
});

describe('htmlToMarkdown', () => {
  it('keeps headings, lists, tables and code; drops scripts, styles and attributes', () => {
    const { text, title } = htmlToMarkdown(`<!doctype html><html><head><title> Help  Centre </title>
      <script>steal()</script><style>.x{}</style></head><body>
      <h1>Getting started</h1><p>Welcome &amp; <a href="javascript:x">hello</a>.</p>
      <h2>Steps</h2><ol><li>Sign up</li><li>Invite <em>team</em></li></ol>
      <ul><li>One<ul><li>Nested</li></ul></li></ul>
      <table><tr><th>Plan</th><th>Price</th></tr><tr><td>Team</td><td>$8</td></tr></table>
      <pre>npm   install</pre><p>Use <code>npx</code>.</p>
      <svg><text>svg text</text></svg><noscript>enable js</noscript><button>Click</button>
      </body></html>`);
    expect(title).toBe('Help Centre');
    expect(text).toContain('# Getting started');
    expect(text).toContain('Welcome & hello.');
    expect(text).toContain('## Steps');
    expect(text).toContain('1. Sign up');
    expect(text).toContain('2. Invite team');
    expect(text).toContain('  - Nested');
    expect(text).toContain('Plan | Price');
    expect(text).toContain('Team | $8');
    expect(text).toContain('```\nnpm   install\n```');
    expect(text).toContain('`npx`');
    expect(text).not.toMatch(/steal|\.x\{|svg text|enable js|Click|javascript/);
  });
});

describe('detectSourceType (extension allowlist, declared type, magic bytes)', () => {
  it('accepts the four supported types with generic or matching MIME types', () => {
    expect(detectSourceType(file('a.md', '# x', 'text/markdown'))).toBe('markdown');
    expect(detectSourceType(file('a.markdown', '# x', 'application/octet-stream'))).toBe(
      'markdown',
    );
    expect(detectSourceType(file('a.md', '# x', 'text/plain'))).toBe('markdown');
    expect(detectSourceType(file('a.TXT', 'x'))).toBe('text');
    expect(detectSourceType(file('a.htm', '<p>x</p>', 'text/html; charset=utf-8'))).toBe('html');
    expect(detectSourceType(file('a.pdf', '%PDF-1.7 ...', 'application/pdf'))).toBe('pdf');
  });

  it.each([
    ['tool.exe', 'MZ', '', 'UNSUPPORTED_FILE_TYPE'],
    ['a.docx', 'PK\u0003\u0004', '', 'UNSUPPORTED_FILE_TYPE'],
    ['noext', 'text', '', 'UNSUPPORTED_FILE_TYPE'],
    ['a.svg', '<svg/>', 'image/svg+xml', 'UNSUPPORTED_FILE_TYPE'],
    ['a.pdf', '# not pdf', 'application/pdf', 'FILE_CONTENT_MISMATCH'],
    ['a.md', '%PDF-1.4', 'text/markdown', 'FILE_CONTENT_MISMATCH'],
    ['a.md', '\u001F\u008Bgzip', '', 'FILE_CONTENT_MISMATCH'],
    ['a.txt', 'a\u0000b', '', 'FILE_CONTENT_MISMATCH'],
    ['a.md', '# x', 'image/png', 'FILE_CONTENT_MISMATCH'],
    ['a.pdf', '%PDF-1.4', 'text/plain', 'FILE_CONTENT_MISMATCH'],
    ['a.md', '', '', 'FILE_UNREADABLE'],
  ])('%s (%s, %s) -> %s', async (name, content, mime, expected) => {
    expect(await reason(extractDocument(file(name, Buffer.from(content, 'latin1'), mime)))).toBe(
      expected,
    );
  });

  it('rejects invalid UTF-8 and UTF-16 text files', async () => {
    expect(await reason(extractDocument(file('a.txt', Buffer.from([0xc3, 0x28]))))).toBe(
      'FILE_CONTENT_MISMATCH',
    );
    expect(
      await reason(extractDocument(file('a.txt', Buffer.from([0xff, 0xfe, 0x41, 0x00])))),
    ).toBe('FILE_CONTENT_MISMATCH');
  });
});

describe('extractDocument', () => {
  it('markdown: sanitised body and first heading as title', async () => {
    const out = await extractDocument(
      file('a.md', '﻿# Title <b>x</b>\r\n\r\nBody <script>x</script>'),
    );
    expect(out).toEqual({ sourceType: 'markdown', body: '# Title x\n\nBody', title: 'Title x' });
  });

  it('caps extracted text', async () => {
    expect(
      await reason(extractDocument(file('a.txt', 'x'.repeat(2_000)), { maxChars: 1_000 })),
    ).toBe('FILE_UNREADABLE');
  });
});

describe('extractPdf (worker thread, heap cap, inflate budget)', () => {
  it('extracts text and turns large fonts into headings', async () => {
    const pdf = makePdf(
      [
        [
          { text: 'Battery guide', size: 24 },
          { text: 'Charge fully before first use.' },
          { text: 'Do not leave it in a hot car.' },
          { text: 'Storage', size: 16 },
          { text: 'Store at half charge.' },
        ],
        [{ text: 'Page two text.' }],
      ],
      { title: 'Battery handbook' },
    );
    const out = await extractPdf(pdf);
    expect(out.title).toBe('Battery handbook');
    expect(out.text).toContain('# Battery guide');
    expect(out.text).toContain('## Storage');
    expect(out.text).toContain('Charge fully before first use.');
    expect(out.text).toContain('Page two text.');
  });

  it('rejects a decompression bomb before pdf.js parses it', async () => {
    const bomb = deflateSync(Buffer.alloc(64 * 1024 * 1024));
    const err = await extractPdf(makePdf([[{ text: 'x' }]], { extraStream: bomb }), {
      maxInflatedBytes: 16 * 1024 * 1024,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FileRejectedError);
    expect((err as Error).message).toMatch(/unsafe size/);
  });

  it('rejects corrupt PDFs, PDFs without text and too many pages', async () => {
    expect(await reason(extractPdf(Buffer.from('%PDF-1.7\nnot really')))).toBe('FILE_UNREADABLE');
    expect(await reason(extractPdf(makePdf([[{ text: ' ' }]])))).toBe('FILE_UNREADABLE');
    const pages = Array.from({ length: 4 }, () => [{ text: 'page' }]);
    const err = await extractPdf(makePdf(pages), { maxPages: 3 }).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/more than 3 pages/);
  });

  it('a pathological PDF is stopped by the deadline', async () => {
    const err = await extractPdf(makePdf([[{ text: 'slow' }]]), { timeoutMs: 1 }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(FileRejectedError);
  });
});
