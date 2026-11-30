import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { Semaphore } from '../../../infra/security/semaphore.js';

/**
 * PDF text extraction in a sandboxed child PROCESS (review C1).
 *
 * A worker thread's heap cap does not bound pdf.js decode buffers (ArrayBuffers), so a tiny PDF
 * with a nested filter chain could grow the API's RSS by gigabytes. Here every extraction:
 * 1. runs in a separate Node process with a minimal environment (no secrets) and a V8 heap
 *    cap, watched by an RSS watchdog (SIGKILL above the limit, polled every 10 ms) and a
 *    wall-clock deadline. (`ulimit -v` cannot be used: pdf.js triggers WebAssembly, whose
 *    memory reservations need gigabytes of virtual address space; a cgroup/container limit is
 *    the Phase 9 hardening.);
 * 2. is pre-scanned in that child before pdf.js sees it: only single, direct `/FlateDecode`
 *    (or image) filters are accepted, so filter chains (`[/FlateDecode /FlateDecode]`,
 *    `/ASCII85Decode`, `/LZWDecode`, indirect `/Filter` references, `#xx`-escaped names) are
 *    refused; every Flate stream is inflated against one shared output budget; objects and
 *    pages are capped;
 * 3. is serialised process-wide (one PDF at a time on the 512 MB instance).
 */
export class PdfRejectedError extends Error {
  constructor(
    readonly code: 'bomb' | 'encrypted' | 'corrupt' | 'pages' | 'chars' | 'filters' | 'objects',
    message: string,
  ) {
    super(message);
    this.name = 'PdfRejectedError';
  }
}

export interface PdfLimits {
  maxChars?: number;
  maxPages?: number;
  /** Total bytes all Flate streams may inflate to (pre-scan, default 64 MiB). */
  maxInflatedBytes?: number;
  /** Objects in the file (default 100 000). */
  maxObjects?: number;
  /** Wall-clock budget (default 20 s). */
  timeoutMs?: number;
  /** RSS of the child above which it is killed (default 256 MiB). */
  maxRssBytes?: number;
  /** Tests only: skip the pre-scan to prove the process limits hold on their own. */
  skipPrescan?: boolean;
}

const CHILD_SOURCE = String.raw`
const zlib = require('node:zlib');
const { readFileSync } = require('node:fs');
const LIMITS = JSON.parse(process.env.PDF_LIMITS);
const out = (o) => { process.stdout.write(JSON.stringify(o)); process.exit(0); };

const IMAGE_FILTERS = new Set(['DCTDecode', 'DCT', 'JPXDecode', 'CCITTFaxDecode', 'CCF', 'JBIG2Decode']);
const FLATE = new Set(['FlateDecode', 'Fl']);
const decodeName = (n) => n.replace(/#([0-9A-Fa-f]{2})/g, (_m, h) => String.fromCharCode(parseInt(h, 16)));

function prescan(buf) {
  const s = buf.toString('latin1');
  // Objects cap.
  let objects = 0;
  for (let i = s.indexOf(' obj'); i >= 0; i = s.indexOf(' obj', i + 4)) {
    if (++objects > LIMITS.maxObjects) return 'objects';
  }
  // Filters: every /Filter key (names may be #xx-escaped) must be a single direct Flate or image filter.
  const NAME = /\/[^\s\/<>\[\]()%{}]{1,127}/g;
  let m;
  while ((m = NAME.exec(s))) {
    if (decodeName(m[0]) !== '/Filter') continue;
    let i = NAME.lastIndex;
    while (i < s.length && /\s/.test(s[i])) i++;
    let names;
    if (s[i] === '/') {
      const n = /^\/[^\s\/<>\[\]()%{}]{1,127}/.exec(s.slice(i, i + 130));
      names = n ? [n[0]] : [];
    } else if (s[i] === '[') {
      const end = s.indexOf(']', i);
      if (end < 0 || end - i > 512) return 'filters';
      names = s.slice(i + 1, end).match(/\/[^\s\/<>\[\]()%{}]{1,127}/g) || [];
      if (s.slice(i + 1, end).replace(/\/[^\s\/<>\[\]()%{}]{1,127}/g, '').trim() !== '') return 'filters';
    } else {
      return 'filters'; // indirect reference or malformed
    }
    if (names.length !== 1) return 'filters';
    const name = decodeName(names[0]).slice(1);
    if (!FLATE.has(name) && !IMAGE_FILTERS.has(name)) return 'filters';
  }
  // Inflate every stream body against one shared budget.
  let used = 0;
  let pos = 0;
  for (;;) {
    let start = buf.indexOf('stream', pos, 'latin1');
    if (start < 0) break;
    if (start >= 3 && buf.toString('latin1', start - 3, start) === 'end') { pos = start + 6; continue; }
    start += 6;
    if (buf[start] === 0x0d) start++;
    if (buf[start] === 0x0a) start++;
    const end = buf.indexOf('endstream', start, 'latin1');
    if (end < 0) break;
    pos = end + 9;
    const body = buf.subarray(start, end);
    if (body.length < 2) continue;
    let inflated;
    try {
      inflated = zlib.inflateSync(body, { maxOutputLength: Math.max(1, LIMITS.maxInflated - used), finishFlush: zlib.constants.Z_SYNC_FLUSH });
    } catch (e) {
      if (e && (e.code === 'ERR_BUFFER_TOO_LARGE' || e instanceof RangeError)) return 'bomb';
      continue; // not a deflate stream (images)
    }
    used += inflated.length;
    if (used >= LIMITS.maxInflated) return 'bomb';
  }
  return null;
}

(async () => {
  const data = readFileSync(0);
  if (!LIMITS.skipPrescan) {
    const verdict = prescan(data);
    if (verdict) out({ ok: false, code: verdict });
  }
  const pdfjs = await import(process.env.PDFJS_URL);
  let doc;
  try {
    doc = await pdfjs.getDocument({ data: new Uint8Array(data), isEvalSupported: false, disableFontFace: true,
      useSystemFonts: false, stopAtErrors: false, verbosity: 0 }).promise;
  } catch (e) {
    out({ ok: false, code: e && e.name === 'PasswordException' ? 'encrypted' : 'corrupt' });
  }
  if (doc.numPages > LIMITS.maxPages) out({ ok: false, code: 'pages' });
  let title = null;
  try {
    const meta = await doc.getMetadata();
    const t = meta && meta.info && meta.info.Title;
    if (typeof t === 'string' && t.trim()) title = t.trim().slice(0, 200);
  } catch {}
  const lines = [];
  let chars = 0;
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    let line = '';
    let height = 0;
    for (const item of content.items) {
      if (typeof item.str !== 'string') continue;
      line += item.str;
      height = Math.max(height, Math.abs(item.height || 0));
      if (item.hasEOL) { lines.push({ text: line, height }); chars += line.length; line = ''; height = 0; }
    }
    if (line) { lines.push({ text: line, height }); chars += line.length; }
    lines.push({ text: '', height: 0 });
    page.cleanup();
    if (chars > LIMITS.maxChars) out({ ok: false, code: 'chars' });
  }
  const heights = lines.filter((l) => l.text.trim() && l.height > 0).map((l) => l.height).sort((a, b) => a - b);
  const median = heights.length ? heights[Math.floor((heights.length - 1) / 2)] : 0;
  const text = [];
  for (const l of lines) {
    const t = l.text.replace(/\s+/g, ' ').trim();
    if (!t) { text.push(''); continue; }
    const heading = median > 0 && l.height >= median * 1.3 && t.length <= 100 && !/[.,;:]$/.test(t);
    if (heading) text.push('', (l.height >= median * 1.8 ? '# ' : '## ') + t, '');
    else text.push(t);
  }
  out({ ok: true, text: text.join('\n'), title });
})().catch(() => out({ ok: false, code: 'corrupt' }));
`;

const require = createRequire(import.meta.url);
let pdfjsUrl: string | undefined;
const pdfjs = () =>
  (pdfjsUrl ??= pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href);

/** One PDF extraction at a time per process (review M8). */
const pdfSlots = new Semaphore(1);

function rssOf(pid: number): number {
  try {
    const m = /VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${String(pid)}/status`, 'utf8'));
    return m?.[1] ? Number(m[1]) * 1024 : 0;
  } catch {
    return 0;
  }
}

interface ChildResult {
  ok: boolean;
  code?: PdfRejectedError['code'];
  text?: string;
  title?: string | null;
}

const MESSAGES: Record<PdfRejectedError['code'], string> = {
  bomb: 'The PDF expands to an unsafe size when decompressed',
  filters: 'The PDF uses unsupported or nested stream filters',
  objects: 'The PDF has too many objects',
  encrypted: 'The PDF is password protected',
  corrupt: 'The PDF could not be read',
  pages: 'The PDF has too many pages',
  chars: 'The PDF contains too much text; split it into smaller files',
};

/** Extracts the text of a PDF (markdown with heading guesses) or throws PdfRejectedError. */
export function extractPdfText(
  bytes: Buffer,
  limits: PdfLimits = {},
): Promise<{ text: string; title: string | null }> {
  return pdfSlots.run(() => runChild(bytes, limits));
}

async function runChild(
  bytes: Buffer,
  limits: PdfLimits,
): Promise<{ text: string; title: string | null }> {
  const maxRss = limits.maxRssBytes ?? 256 * 1024 * 1024;
  const child = spawn(
    process.execPath,
    ['--max-old-space-size=96', '--max-semi-space-size=8', '-e', CHILD_SOURCE],
    {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        PATH: process.env['PATH'] ?? '',
        PDFJS_URL: pdfjs(),
        PDF_LIMITS: JSON.stringify({
          maxChars: limits.maxChars ?? 1_000_000,
          maxPages: limits.maxPages ?? 500,
          maxInflated: limits.maxInflatedBytes ?? 64 * 1024 * 1024,
          maxObjects: limits.maxObjects ?? 100_000,
          skipPrescan: limits.skipPrescan === true,
        }),
      },
    },
  );
  const state: { killedFor: 'bomb' | 'corrupt' | null } = { killedFor: null };
  const kill = (reason: 'bomb' | 'corrupt') => {
    state.killedFor ??= reason;
    child.kill('SIGKILL');
  };
  const watchdog = setInterval(() => {
    if (child.pid !== undefined && rssOf(child.pid) > maxRss) kill('bomb');
  }, 10);
  const deadline = setTimeout(() => {
    kill('corrupt');
  }, limits.timeoutMs ?? 20_000);
  const chunks: Buffer[] = [];
  let size = 0;
  child.stdout.on('data', (c: Buffer) => {
    size += c.length;
    if (size > 16 * 1024 * 1024) kill('corrupt');
    else chunks.push(c);
  });
  child.stdin.on('error', () => undefined);
  child.stdin.end(bytes);
  const exit = await new Promise<number | null>((resolve) => {
    child.once('close', (code) => {
      resolve(code);
    });
    child.once('error', () => {
      resolve(null);
    });
  });
  clearInterval(watchdog);
  clearTimeout(deadline);
  const killedFor = state.killedFor;
  let result: ChildResult = { ok: false, code: killedFor ?? (exit === 0 ? 'corrupt' : 'bomb') };
  if (!killedFor && exit === 0) {
    try {
      result = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ChildResult;
    } catch {
      result = { ok: false, code: 'corrupt' };
    }
  }
  if (!result.ok) {
    const code = result.code ?? 'corrupt';
    throw new PdfRejectedError(code, MESSAGES[code]);
  }
  return { text: result.text ?? '', title: result.title ?? null };
}
