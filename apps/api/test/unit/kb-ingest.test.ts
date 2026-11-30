import { createDeflate, deflateSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import {
  detectSourceType,
  extractDocument,
  FileRejectedError,
} from '../../src/modules/kb/ingest/extract.js';
import { htmlToMarkdown, normaliseText } from '../../src/modules/kb/ingest/normalise.js';
import { extractPdfText, PdfRejectedError } from '../../src/modules/kb/ingest/pdf.js';
import { heavyJobs } from '../../src/modules/kb/ingest/sandbox.js';
import {
  MarkdownBusyError,
  MarkdownSanitiser,
  MarkdownTooComplexError,
  pathologicalMarkup,
  SANITISE_MAX_CHARS,
} from '../../src/modules/kb/ingest/safe-markdown.js';
import { makePdf, pdfWithContent } from '../helpers/kb-harness.js';

const sanitiser = new MarkdownSanitiser();
afterAll(async () => {
  await sanitiser.close();
});
const clean = async (md: string) => (await sanitiser.sanitise(md)).markdown;
const render = async (md: string) => (await sanitiser.sanitise(md)).html;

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

describe('markdown sanitiser (CommonMark AST, review H1)', () => {
  it.each([
    ['https://example.com', 'https://example.com'],
    ['/relative/path', '/relative/path'],
    ['#anchor', '#anchor'],
    ['mailto:help@example.com', 'mailto:help@example.com'],
    ['javascript:alert(1)', '#'],
    ['JAVASCRIPT:alert(1)', '#'],
    ['jav&#x61;script:alert(1)', '#'],
    ['java&Tab;script:alert(1)', '#'],
    ['java&NewLine;script:alert(1)', '#'],
    ['&#106;avascript:alert(1)', '#'],
    ['data:text/html;base64,PHNjcmlwdD4=', '#'],
    ['vbscript:msgbox', '#'],
    ['file:///etc/passwd', '#'],
  ])('link target %s', async (url, expected) => {
    const out = await clean(`[x](${url})`);
    expect(out).toBe(`[x](${expected})`);
  });

  // The five bypasses found by the review (PROBE-C), each stored verbatim by the old sanitiser.
  it.each([
    ['code span across paragraphs', '`a\n\n<img src=x onerror=alert(1)>\n\nb`'],
    ['escaped backticks', '\\`<img src=x onerror=alert(2)>\\`'],
    ['fence with a backtick in the info string', '``` x`\n<img src=x onerror=alert(3)>\n```'],
    ['nested brackets in link text', '[a [b] c](javascript:alert(4))'],
    ['named entity inside the scheme', '[x](java&Tab;script:alert(5))'],
  ])('review payload: %s', async (_name, payload) => {
    const md = payload.replace(/\\n/g, '\n');
    const out = await sanitiser.sanitise(md);
    expect(out.markdown).not.toMatch(/<img|onerror|javascript:/i);
    expect(out.html).not.toMatch(/<img|onerror|javascript:/i);
  });

  // A broader XSS corpus: raw HTML in every position and URL trickery.
  it.each([
    '<script>alert(1)</script>',
    'x <script>alert(1)</script> y',
    '<img src=x onerror=alert(1)>',
    '<svg/onload=alert(1)>',
    '<a href="javascript:alert(1)">a</a>',
    '<iframe src="//evil"></iframe>',
    '<details open ontoggle=alert(1)>',
    '<!-- --><script>alert(1)</script>',
    '<div>\n\n<script>alert(1)</script>\n\n</div>',
    '![i](javascript:alert(1))',
    '![i](data:image/svg+xml,<svg onload=alert(1)>)',
    '<javascript:alert(1)>',
    '[r]: javascript:alert(1)\n\n[x][r]',
    '[x](  javascript:alert(1)  )',
    '[x](<javascript:alert(1)>)',
    '[x](%6Aavascript:alert(1))',
    '[x](javas\tcript:alert(1))',
    '<<script>alert(1)</script>',
    '<IMG SRC="jav&#x09;ascript:alert(1)">',
    '<a href="&#106;avascript:alert(1)">x</a>',
    '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>',
    '<style>@import "//evil"</style>',
    '<form action="javascript:alert(1)"><button>x</button></form>',
    '<object data="javascript:alert(1)">',
    '```\n</code><script>alert(1)</script>\n```',
  ])('corpus: %s', async (payload) => {
    const md = payload.replace(/\\n/g, '\n').replace(/\\t/g, '\t');
    const out = await sanitiser.sanitise(md);
    // No live tag survives (escaped text such as "&lt;svg" is inert), no handler attribute, no
    // script URL in an attribute.
    expect(out.html).not.toMatch(
      /<(script|iframe|svg|style|object|form|details|math|embed|link|meta)\b/i,
    );
    expect(out.html).not.toMatch(/<[^>]*\son\w+\s*=/i);
    expect(out.html).not.toMatch(/(href|src)\s*=\s*"\s*(javascript|data|vbscript):/i);
    const reparsed = await sanitiser.sanitise(out.markdown);
    expect(reparsed.html).toBe(out.html); // the stored source is stable and safe to re-render
  });

  it('keeps ordinary markdown, code (as text) and safe links', async () => {
    const md =
      '# Title\n\nHello **world** and [ok](https://a.b/c_(d)).\n\n```html\n<script>kept as code</script>\n```\n\nUse `<b>x</b>`.';
    const out = await sanitiser.sanitise(md.replace(/\\n/g, '\n'));
    expect(out.html).toContain('<a href="https://a.b/c_(d)">ok</a>');
    expect(out.markdown).toContain('<script>kept as code</script>');
    expect(out.html).toContain('<h1>Title</h1>');
    expect(out.html).toContain('<strong>world</strong>');
    expect(out.html).toContain('&lt;script&gt;kept as code&lt;/script&gt;');
    expect(out.html).toContain('<code>&lt;b&gt;x&lt;/b&gt;</code>');
  });

  it('renders remote images as links, never as <img> (no tracking pixels, review L-R5)', async () => {
    const html = await render('![Pixel](https://tracker.example/p.gif)');
    expect(html).not.toContain('<img');
    expect(html).toContain('<a href="https://tracker.example/p.gif">Pixel</a>');
  });

  it('drops raw HTML tags but keeps the text between inline tags', async () => {
    expect(await clean('a <b onclick="x()">bold</b> c')).toBe('a bold c');
    expect(await render('safe <script>evil(); more text')).not.toContain('<script');
  });

  it('rejects input above the size bound before parsing', async () => {
    await expect(sanitiser.sanitise('x'.repeat(SANITISE_MAX_CHARS + 1))).rejects.toBeInstanceOf(
      MarkdownTooComplexError,
    );
  });

  it.each([
    ['brackets', '['.repeat(20_000)],
    ['unclosed tags', '<a '.repeat(20_000)],
    ['backticks', '`'.repeat(20_000)],
    ['punctuation run', '!'.repeat(20_000)],
    ['emphasis delimiters', '_a*'.repeat(20_000)],
  ])('rejects degenerate markup before parsing: %s', async (_name, input) => {
    expect(pathologicalMarkup(input)).toBe(true);
    await expect(sanitiser.sanitise(input)).rejects.toBeInstanceOf(MarkdownTooComplexError);
  });

  it('accepts real articles, link lists, tables and code samples', () => {
    const doc = [
      '# Guide',
      ...Array.from(
        { length: 200 },
        (_, i) => `- [Link ${String(i)}](https://example.com/${String(i)})`,
      ),
      '| Plan | Price |',
      '| --- | --- |',
      '| Team | $8 |',
      '```html',
      '<div class="x"><span>hello</span></div>',
      '```',
      'Plain prose with a sentence, a comma; and a question?',
    ].join('\n');
    expect(pathologicalMarkup(doc)).toBe(false);
  });

  it('limits concurrent jobs per workspace so one tenant cannot fill the queue', async () => {
    const limited = new MarkdownSanitiser({ maxPerKey: 1 });
    const first = limited.sanitise('# One', 'ws-a');
    await expect(limited.sanitise('# Two', 'ws-a')).rejects.toBeInstanceOf(MarkdownBusyError);
    await expect(limited.sanitise('# Other tenant', 'ws-b')).resolves.toBeTruthy();
    await first;
    await expect(limited.sanitise('# Three', 'ws-a')).resolves.toBeTruthy();
    await limited.close();
  });

  it("the reviewer's 1M-character link list never grows the API process (review R2)", async () => {
    const line =
      '- [Read the guide on configuring things](https://docs.example.com/guide/section)\n';
    const list = line.repeat(Math.floor(1_000_000 / line.length));
    expect(pathologicalMarkup(list)).toBe(false);
    const rss = process.memoryUsage().rss;
    let peak = rss;
    const timer = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().rss);
    }, 20);
    const outcome = await sanitiser.sanitise(list).then(
      () => 'ok',
      (e: unknown) => (e instanceof Error ? e.name : 'error'),
    );
    clearInterval(timer);
    expect(['ok', 'MarkdownTooComplexError']).toContain(outcome);
    // Parsing happens in a child process: the API grows only by the input and output strings.
    expect(peak - rss).toBeLessThan(64 * 1024 * 1024);
  }, 60_000);

  it('PDF extraction and sanitising never run at the same time (one heavy job per instance)', async () => {
    let max = 0;
    const timer = setInterval(() => {
      max = Math.max(max, heavyJobs.inFlight);
    }, 2);
    await Promise.all([
      extractPdfText(makePdf([[{ text: 'Concurrent', size: 20 }, { text: 'body' }]])),
      sanitiser.sanitise('# Concurrent\n\nbody'),
      sanitiser.sanitise('# Second\n\nbody'),
    ]);
    clearInterval(timer);
    expect(max).toBe(1);
  }, 60_000);

  it('kills a run over its deadline and recovers for the next document', async () => {
    const slow = new MarkdownSanitiser({ timeoutMs: 1 });
    await expect(slow.sanitise('['.repeat(200_000))).rejects.toBeInstanceOf(
      MarkdownTooComplexError,
    );
    await slow.close();
    expect(await clean('still *works*')).toBe('still *works*');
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
  it('markdown: sanitised body, its render and the first heading as title', async () => {
    const out = await extractDocument(
      file('a.md', '\uFEFF# Title <b>x</b>\r\n\r\nBody <script>x</script>'),
    );
    expect(out).toMatchObject({
      sourceType: 'markdown',
      body: '# Title x\n\nBody x',
      title: 'Title x',
    });
    expect(out.html).toBe('<h1>Title x</h1>\n<p>Body x</p>');
  });

  it('plain text is sanitised like markdown (it is rendered as markdown)', async () => {
    const out = await extractDocument(
      file('a.txt', '[x](javascript:alert(1)) <img src=x onerror=alert(1)>'),
    );
    expect(out.body).not.toMatch(/javascript|onerror/);
  });

  it('caps extracted text', async () => {
    expect(
      await reason(extractDocument(file('a.txt', 'x'.repeat(2_000)), { maxChars: 1_000 })),
    ).toBe('FILE_UNREADABLE');
  });
});

/** Streams `mib` MiB of spaces through deflate (never holds the decoded data in memory). */
async function deflateLarge(mib: number): Promise<Buffer> {
  const d = createDeflate({ level: 9 });
  const out: Buffer[] = [];
  d.on('data', (c: Buffer) => out.push(c));
  const chunk = Buffer.alloc(1024 * 1024, 0x20);
  for (let i = 0; i < mib; i++) {
    if (!d.write(chunk)) await new Promise((r) => d.once('drain', r));
  }
  await new Promise((r) => d.end(r));
  return Buffer.concat(out);
}

/** The reviewer's probe: a content stream through [/FlateDecode /FlateDecode] that decodes to `mib` MiB. */
let bombCache: Buffer | undefined;
async function nestedBomb(): Promise<Buffer> {
  bombCache ??= pdfWithContent(
    deflateSync(await deflateLarge(1024), { level: 9 }),
    '[/FlateDecode /FlateDecode]',
  );
  return bombCache;
}

const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'accepted',
    (e: unknown) => (e instanceof PdfRejectedError ? e.code : String(e)),
  );

describe('extractPdfText (child process sandbox, review C1)', () => {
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
    const out = await extractPdfText(pdf);
    expect(out.title).toBe('Battery handbook');
    expect(out.text).toContain('# Battery guide');
    expect(out.text).toContain('## Storage');
    expect(out.text).toContain('Charge fully before first use.');
    expect(out.text).toContain('Page two text.');
  });

  it("refuses the reviewer's 2 KB double-Flate bomb before pdf.js runs, without growing the API", async () => {
    const pdf = await nestedBomb(); // decodes to 1 GiB through [/FlateDecode /FlateDecode]
    expect(pdf.length).toBeLessThan(4_000);
    const rss = process.memoryUsage().rss;
    const err = await extractPdfText(pdf).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PdfRejectedError);
    expect((err as PdfRejectedError).code).toBe('filters');
    expect(process.memoryUsage().rss - rss).toBeLessThan(64 * 1024 * 1024);
  }, 120_000);

  it.each([
    ['/ASCII85Decode', 'filters'],
    ['/LZWDecode', 'filters'],
    ['[/ASCIIHexDecode /FlateDecode]', 'filters'],
    ['/Fl#61teDecode#20', 'filters'],
    ['9 0 R', 'filters'],
  ])('refuses filter %s', async (filter, code) => {
    const err = await extractPdfText(
      pdfWithContent(deflateSync(Buffer.from('BT ET')), filter),
    ).catch((e: unknown) => e);
    expect((err as PdfRejectedError).code).toBe(code);
  });

  it('accepts #xx-escaped Flate names and still budgets them', async () => {
    const bomb = deflateSync(Buffer.alloc(32 * 1024 * 1024, 0x20));
    const err = await extractPdfText(pdfWithContent(bomb, '/Fl#61teDecode'), {
      maxInflatedBytes: 8 * 1024 * 1024,
    }).catch((e: unknown) => e);
    expect((err as PdfRejectedError).code).toBe('bomb');
  });

  it('without the pre-scan, the process limits alone stop a bomb (backstop)', async () => {
    const rss = process.memoryUsage().rss;
    const err = await extractPdfText(await nestedBomb(), {
      skipPrescan: true,
      timeoutMs: 30_000,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PdfRejectedError);
    expect(['bomb', 'corrupt']).toContain((err as PdfRejectedError).code);
    expect(process.memoryUsage().rss - rss).toBeLessThan(64 * 1024 * 1024);
  }, 120_000);

  it('the tokenising pre-scan sees /Filter after a NUL delimiter (review R1)', async () => {
    const pdf = pdfWithContent(
      deflateSync(deflateSync(Buffer.from('BT ET'))),
      '[/FlateDecode /FlateDecode]',
    );
    const nul = Buffer.from(pdf.toString('latin1').replace('/Filter ', '/Filter\u0000'), 'latin1');
    expect(nul.length).toBe(pdf.length);
    expect(await codeOf(extractPdfText(nul))).toBe('filters');
  });

  it('a Flate stream cut short by "endstream" bytes is refused (review R1)', async () => {
    const data = deflateSync(Buffer.alloc(4 * 1024 * 1024, 0x20));
    const half = Math.floor(data.length / 2);
    const body = Buffer.concat([
      data.subarray(0, half),
      Buffer.from('\nendstream\n'),
      data.subarray(half),
    ]);
    // An indirect /Length that does not resolve forces the scan to the first "endstream".
    const pdf = Buffer.from(
      pdfWithContent(body, '/FlateDecode')
        .toString('latin1')
        .replace(/\/Length \d+/, '/Length 99 0 R'),
      'latin1',
    );
    expect(['corrupt', 'filters']).toContain(await codeOf(extractPdfText(pdf)));
  });

  it('a declared /Length that does not end at "endstream" is refused', async () => {
    const pdf = pdfWithContent(deflateSync(Buffer.from('BT ET')), '/FlateDecode');
    const lying = Buffer.from(
      pdf
        .toString('latin1')
        .replace(/\/Length (\d+)/, (_m, n: string) => `/Length ${String(Number(n) - 3)}`),
      'latin1',
    );
    expect(await codeOf(extractPdfText(lying))).toBe('corrupt');
  });

  it('rejects corrupt PDFs, too many objects and too many pages', async () => {
    expect(await codeOf(extractPdfText(Buffer.from('%PDF-1.7\nnot really')))).toBe('corrupt');
    const pages = Array.from({ length: 4 }, () => [{ text: 'page' }]);
    expect(await codeOf(extractPdfText(makePdf(pages), { maxPages: 3 }))).toBe('pages');
    expect(await codeOf(extractPdfText(makePdf(pages), { maxObjects: 3 }))).toBe('objects');
  });

  it('a PDF without text is refused by extractDocument', async () => {
    expect(await reason(extractDocument(file('a.pdf', makePdf([[{ text: ' ' }]]))))).toBe(
      'FILE_UNREADABLE',
    );
  });

  it('a pathological PDF is stopped by the deadline', async () => {
    const err = await extractPdfText(makePdf([[{ text: 'slow' }]]), { timeoutMs: 1 }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(PdfRejectedError);
  });
});
