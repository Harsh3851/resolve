import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { heavyJobs, runSandboxed } from './sandbox.js';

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
  /** RSS of the child above which it is killed (default 192 MiB, see sandbox.ts budget). */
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
// PDF lexical classes (ISO 32000 7.2.2): NUL, tab, LF, FF, CR and space are white space.
const WS = new Set([0, 9, 10, 12, 13, 32]);
const DELIM = new Set([40, 41, 60, 62, 91, 93, 123, 125, 47, 37]); // ( ) < > [ ] { } / %
const regular = (c) => c !== undefined && !WS.has(c) && !DELIM.has(c);
const decodeName = (n) => n.replace(/#([0-9A-Fa-f]{2})/g, (_m, h) => String.fromCharCode(parseInt(h, 16)));

/** Reads a name token at buf[i] === '/'; returns [decodedName, nextIndex]. */
function readName(buf, i) {
  let j = i + 1;
  while (j < buf.length && regular(buf[j]) && j - i < 256) j++;
  return [decodeName(buf.toString('latin1', i + 1, j)), j];
}
const skipWs = (buf, i) => { while (i < buf.length && WS.has(buf[i])) i++; return i; };
function readInt(buf, i) {
  let j = i;
  while (j < buf.length && buf[j] >= 48 && buf[j] <= 57 && j - i < 12) j++;
  return j > i ? [Number(buf.toString('latin1', i, j)), j] : [null, i];
}

/** The value after a key: a single filter name list, or a length (direct or indirect). */
function filterNames(buf, i) {
  i = skipWs(buf, i);
  if (buf[i] === 47) return [readName(buf, i)[0]];
  if (buf[i] !== 91) return null; // indirect reference or anything else: refused
  const names = [];
  let j = skipWs(buf, i + 1);
  while (j < buf.length && buf[j] !== 93) {
    if (buf[j] !== 47 || names.length > 4 || j - i > 512) return null;
    const [n, k] = readName(buf, j);
    names.push(n);
    j = skipWs(buf, k);
  }
  return buf[j] === 93 ? names : null;
}

function prescan(buf) {
  // Pass 1, tokenised: every /Filter key must hold exactly one direct Flate or image filter;
  // remember each stream dictionary's /Filter and /Length on the way.
  let objects = 0;
  let dict = { flate: false, length: null };
  const streams = [];
  for (let i = 0; i < buf.length; i++) {
    const c = buf[i];
    if (c === 47) {
      const [name, next] = readName(buf, i);
      if (name === 'Filter') {
        const names = filterNames(buf, next);
        if (!names || names.length !== 1) return 'filters';
        if (FLATE.has(names[0])) dict.flate = true;
        else if (!IMAGE_FILTERS.has(names[0])) return 'filters';
      } else if (name === 'Length') {
        let j = skipWs(buf, next);
        const [n, k] = readInt(buf, j);
        j = skipWs(buf, k);
        const [g, k2] = readInt(buf, j);
        const k3 = skipWs(buf, k2);
        dict.length = n === null ? null : g !== null && buf[k3] === 82 ? { ref: n, gen: g } : n;
      }
      i = next - 1;
    } else if (c === 111 && buf[i + 1] === 98 && buf[i + 2] === 106 && !regular(buf[i - 1] ?? 32) && !regular(buf[i + 3])) {
      if (++objects > LIMITS.maxObjects) return 'objects'; // "obj"
      dict = { flate: false, length: null };
    } else if (c === 115 && buf.toString('latin1', i, i + 6) === 'stream' && !regular(buf[i - 1] ?? 32) && (buf[i + 6] === 13 || buf[i + 6] === 10)) {
      let start = i + 6;
      if (buf[start] === 13) start++;
      if (buf[start] === 10) start++;
      streams.push({ start, flate: dict.flate, length: dict.length });
      // Skip the raw bytes: by /Length when direct, else to the next "endstream".
      const end = typeof dict.length === 'number' ? start + dict.length : buf.indexOf('endstream', start, 'latin1');
      if (end < 0) break;
      i = end;
    }
  }
  // Pass 2: every Flate stream must inflate completely, against one shared output budget.
  let used = 0;
  for (const st of streams) {
    if (!st.flate) continue;
    let length = st.length;
    if (length && typeof length === 'object') {
      const key = length.ref + ' ' + length.gen + ' obj';
      const at = buf.indexOf(key, 0, 'latin1');
      const [n] = at < 0 ? [null] : readInt(buf, skipWs(buf, at + key.length));
      length = n;
    }
    let end;
    if (typeof length === 'number') {
      end = st.start + length;
      // Anomaly: the declared length does not end at "endstream".
      if (buf.toString('latin1', skipWs(buf, end), skipWs(buf, end) + 9) !== 'endstream') return 'corrupt';
    } else {
      end = buf.indexOf('endstream', st.start, 'latin1');
      if (end < 0) return 'corrupt';
    }
    try {
      // Z_FINISH: a stream cut short (e.g. "endstream" bytes inside the compressed data) fails.
      const out = zlib.inflateSync(buf.subarray(st.start, end), { maxOutputLength: Math.max(1, LIMITS.maxInflated - used) });
      used += out.length;
    } catch (e) {
      return e && (e.code === 'ERR_BUFFER_TOO_LARGE' || e instanceof RangeError) ? 'bomb' : 'corrupt';
    }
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
  return heavyJobs.run(async () => {
    const run = await runSandboxed({
      source: CHILD_SOURCE,
      env: {
        PDFJS_URL: pdfjs(),
        PDF_LIMITS: JSON.stringify({
          maxChars: limits.maxChars ?? 1_000_000,
          maxPages: limits.maxPages ?? 500,
          maxInflated: limits.maxInflatedBytes ?? 64 * 1024 * 1024,
          maxObjects: limits.maxObjects ?? 100_000,
          skipPrescan: limits.skipPrescan === true,
        }),
      },
      input: bytes,
      heapMb: 96,
      maxRssBytes: limits.maxRssBytes ?? 192 * 1024 * 1024,
      timeoutMs: limits.timeoutMs ?? 20_000,
      maxOutputBytes: 16 * 1024 * 1024,
    });
    const result: ChildResult =
      run.output && typeof run.output === 'object'
        ? (run.output as ChildResult)
        : {
            ok: false,
            code:
              run.killedFor === 'memory' || (run.killedFor === null && run.exitCode !== 0)
                ? 'bomb'
                : 'corrupt',
          };
    if (!result.ok) {
      const code = result.code ?? 'corrupt';
      throw new PdfRejectedError(code, MESSAGES[code]);
    }
    return { text: result.text ?? '', title: result.title ?? null };
  });
}
