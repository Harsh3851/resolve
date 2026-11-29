import { createRequire } from 'node:module';
import { extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { KB_UPLOAD_TYPES, type KbSourceType } from '@resolve/shared';
import { htmlToMarkdown, normaliseText, sanitiseMarkdown } from './normalise.js';

/** Why an uploaded file was refused; mapped to HTTP errors by the service. */
export class FileRejectedError extends Error {
  constructor(
    readonly reason: 'UNSUPPORTED_FILE_TYPE' | 'FILE_CONTENT_MISMATCH' | 'FILE_UNREADABLE',
    message: string,
  ) {
    super(message);
    this.name = 'FileRejectedError';
  }
}

export interface UploadedFile {
  filename: string;
  mimeType: string;
  bytes: Buffer;
}

export interface ExtractedDocument {
  sourceType: KbSourceType;
  /** Normalised, sanitised markdown. */
  body: string;
  /** Title found in the content (HTML <title>/<h1>, PDF metadata, first markdown heading). */
  title: string | null;
}

export interface ExtractLimits {
  /** Characters of extracted text (default 1 000 000). */
  maxChars?: number;
  /** PDF pages (default 500). */
  maxPages?: number;
  /** Total bytes all compressed PDF streams may inflate to (default 64 MiB). */
  maxInflatedBytes?: number;
  /** Wall-clock budget for PDF extraction (default 20 s). */
  timeoutMs?: number;
  /** Heap cap of the PDF worker (default 128 MB). */
  workerHeapMb?: number;
}

// Leading bytes of common binary formats that must never be accepted as text.
const BINARY_SIGNATURES: readonly (readonly number[])[] = [
  [0x25, 0x50, 0x44, 0x46, 0x2d], // %PDF-
  [0x50, 0x4b, 0x03, 0x04], // zip / docx / xlsx
  [0x1f, 0x8b], // gzip
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0x4d, 0x5a], // PE (MZ)
  [0x89, 0x50, 0x4e, 0x47], // PNG
  [0xff, 0xd8, 0xff], // JPEG
  [0x47, 0x49, 0x46, 0x38], // GIF8
  [0x42, 0x5a, 0x68], // bzip2
  [0x37, 0x7a, 0xbc, 0xaf], // 7z
  [0xd0, 0xcf, 0x11, 0xe0], // OLE (doc/xls)
];

function startsWith(bytes: Buffer, sig: readonly number[]): boolean {
  return sig.every((b, i) => bytes[i] === b);
}

const GENERIC_MIME = new Set(['', 'application/octet-stream', 'binary/octet-stream']);

/**
 * Decides the source type from the extension (allowlist), then requires the declared type to
 * agree (generic types are accepted) and the content to match: PDFs must start with `%PDF-`;
 * text formats must be valid UTF-8 without NUL bytes or a binary signature.
 */
export function detectSourceType(file: UploadedFile): KbSourceType {
  const ext = extname(file.filename).toLowerCase();
  const entry = (
    Object.entries(KB_UPLOAD_TYPES) as [KbSourceType, (typeof KB_UPLOAD_TYPES)[KbSourceType]][]
  ).find(([, t]) => (t.extensions as readonly string[]).includes(ext));
  if (!entry) {
    throw new FileRejectedError(
      'UNSUPPORTED_FILE_TYPE',
      'Only markdown (.md), text (.txt), HTML (.html) and PDF (.pdf) files are accepted',
    );
  }
  const [type, spec] = entry;
  const mime = (file.mimeType.split(';')[0] ?? '').trim().toLowerCase();
  const textual = type !== 'pdf';
  const mimeOk =
    GENERIC_MIME.has(mime) ||
    (spec.mimeTypes as readonly string[]).includes(mime) ||
    (textual && mime === 'text/plain');
  if (!mimeOk) {
    throw new FileRejectedError(
      'FILE_CONTENT_MISMATCH',
      `The declared type ${mime} does not match a ${ext} file`,
    );
  }
  if (file.bytes.length === 0) {
    throw new FileRejectedError('FILE_UNREADABLE', 'The file is empty');
  }
  if (type === 'pdf') {
    if (!startsWith(file.bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
      throw new FileRejectedError('FILE_CONTENT_MISMATCH', 'The file is not a PDF document');
    }
    return type;
  }
  if (BINARY_SIGNATURES.some((sig) => startsWith(file.bytes, sig)) || file.bytes.includes(0)) {
    throw new FileRejectedError('FILE_CONTENT_MISMATCH', `The file is not a ${ext} text file`);
  }
  if (file.bytes[0] === 0xff && file.bytes[1] === 0xfe) {
    throw new FileRejectedError(
      'FILE_CONTENT_MISMATCH',
      'UTF-16 files are not accepted; save as UTF-8',
    );
  }
  return type;
}

function decodeUtf8(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new FileRejectedError('FILE_CONTENT_MISMATCH', 'The file is not valid UTF-8 text');
  }
}

function firstHeading(markdown: string): string | null {
  const m = /^#{1,6}[ \t]+(.+?)[ \t#]*$/m.exec(markdown);
  return m?.[1]?.trim() ?? null;
}

function capChars(text: string, max: number): string {
  if (text.length > max) {
    throw new FileRejectedError(
      'FILE_UNREADABLE',
      `The document has more than ${String(max)} characters of text; split it into smaller files`,
    );
  }
  return text;
}

/** Validates and converts an upload into sanitised markdown. */
export async function extractDocument(
  file: UploadedFile,
  limits: ExtractLimits = {},
): Promise<ExtractedDocument> {
  const maxChars = limits.maxChars ?? 1_000_000;
  const sourceType = detectSourceType(file);
  switch (sourceType) {
    case 'markdown': {
      const body = capChars(sanitiseMarkdown(decodeUtf8(file.bytes)), maxChars);
      return { sourceType, body, title: firstHeading(body) };
    }
    case 'text': {
      const body = capChars(normaliseText(decodeUtf8(file.bytes)), maxChars);
      return { sourceType, body, title: null };
    }
    case 'html': {
      const { text, title } = htmlToMarkdown(decodeUtf8(file.bytes));
      // htmlToMarkdown emits text only; sanitising again neutralises markdown link syntax that
      // was literal text in the HTML.
      return { sourceType, body: capChars(sanitiseMarkdown(text), maxChars), title };
    }
    case 'pdf': {
      const { text, title } = await extractPdf(file.bytes, limits);
      return { sourceType, body: capChars(sanitiseMarkdown(text), maxChars), title };
    }
  }
}

// ---------------------------------------------------------------------------------------------
// PDF: parsed in a short-lived worker thread with a heap cap and a deadline, so a hostile file
// (decompression bomb, pathological content stream) cannot exhaust the API process. Before
// pdf.js runs, every compressed stream is inflated with a shared output budget.

const require = createRequire(import.meta.url);

const PDF_WORKER = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const zlib = require('node:zlib');

function inflateBudget(bytes, budget) {
  // Every "stream ... endstream" body: try to inflate it with the remaining output budget.
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let used = 0;
  let pos = 0;
  for (;;) {
    let start = buf.indexOf('stream', pos, 'latin1');
    if (start < 0) break;
    if (buf.slice(Math.max(0, start - 3), start).toString('latin1') === 'end') { pos = start + 6; continue; }
    start += 6;
    if (buf[start] === 0x0d) start++;
    if (buf[start] === 0x0a) start++;
    const end = buf.indexOf('endstream', start, 'latin1');
    if (end < 0) break;
    pos = end + 9;
    const body = buf.subarray(start, end);
    if (body.length < 2) continue;
    let out;
    try {
      out = zlib.inflateSync(body, { maxOutputLength: Math.max(1, budget - used), finishFlush: zlib.constants.Z_SYNC_FLUSH });
    } catch (e) {
      if (e && (e.code === 'ERR_BUFFER_TOO_LARGE' || e instanceof RangeError)) return -1;
      continue; // not a deflate stream (images, other filters)
    }
    used += out.length;
    if (used >= budget) return -1;
  }
  return used;
}

(async () => {
  const { data, moduleUrl, maxPages, maxInflated, maxChars } = workerData;
  if (inflateBudget(data, maxInflated) < 0) {
    parentPort.postMessage({ ok: false, code: 'bomb' });
    return;
  }
  const pdfjs = await import(moduleUrl);
  let doc;
  try {
    doc = await pdfjs.getDocument({
      data,
      isEvalSupported: false,
      disableFontFace: true,
      useSystemFonts: false,
      stopAtErrors: false,
      verbosity: 0,
    }).promise;
  } catch (e) {
    parentPort.postMessage({ ok: false, code: e && e.name === 'PasswordException' ? 'encrypted' : 'corrupt' });
    return;
  }
  if (doc.numPages > maxPages) {
    parentPort.postMessage({ ok: false, code: 'pages', pages: doc.numPages });
    return;
  }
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
      if (item.hasEOL) {
        lines.push({ text: line, height });
        chars += line.length;
        line = '';
        height = 0;
      }
    }
    if (line) { lines.push({ text: line, height }); chars += line.length; }
    lines.push({ text: '', height: 0 });
    page.cleanup();
    if (chars > maxChars) { parentPort.postMessage({ ok: false, code: 'chars' }); return; }
  }
  await doc.cleanup().catch(() => undefined);
  const heights = lines.filter((l) => l.text.trim() && l.height > 0).map((l) => l.height).sort((a, b) => a - b);
  const median = heights.length ? heights[Math.floor((heights.length - 1) / 2)] : 0;
  const out = [];
  for (const l of lines) {
    const t = l.text.replace(/\s+/g, ' ').trim();
    if (!t) { out.push(''); continue; }
    const isHeading = median > 0 && l.height >= median * 1.3 && t.length <= 100 && !/[.,;:]$/.test(t);
    if (isHeading) {
      out.push('', (l.height >= median * 1.8 ? '# ' : '## ') + t, '');
    } else {
      out.push(t);
    }
  }
  parentPort.postMessage({ ok: true, text: out.join('\n'), title });
})().catch((e) => parentPort.postMessage({ ok: false, code: 'corrupt', message: String(e && e.message || e) }));
`;

let pdfModuleUrl: string | undefined;
function pdfjsUrl(): string {
  pdfModuleUrl ??= pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href;
  return pdfModuleUrl;
}

interface PdfResult {
  ok: boolean;
  code?: 'bomb' | 'encrypted' | 'corrupt' | 'pages' | 'chars';
  text?: string;
  title?: string | null;
}

export async function extractPdf(
  bytes: Buffer,
  limits: ExtractLimits = {},
): Promise<{ text: string; title: string | null }> {
  const maxPages = limits.maxPages ?? 500;
  const data = new Uint8Array(bytes);
  const worker = new Worker(PDF_WORKER, {
    eval: true,
    workerData: {
      data,
      moduleUrl: pdfjsUrl(),
      maxPages,
      maxInflated: limits.maxInflatedBytes ?? 64 * 1024 * 1024,
      maxChars: limits.maxChars ?? 1_000_000,
    },
    transferList: [data.buffer],
    resourceLimits: {
      maxOldGenerationSizeMb: limits.workerHeapMb ?? 128,
      maxYoungGenerationSizeMb: 16,
    },
    stdout: true,
    stderr: true,
  });
  const result = await new Promise<PdfResult>((resolve) => {
    const timer = setTimeout(() => {
      resolve({ ok: false, code: 'corrupt' });
      void worker.terminate();
    }, limits.timeoutMs ?? 20_000);
    worker.once('message', (msg: PdfResult) => {
      clearTimeout(timer);
      resolve(msg);
    });
    worker.once('error', () => {
      clearTimeout(timer);
      resolve({ ok: false, code: 'corrupt' });
    });
    worker.once('exit', () => {
      clearTimeout(timer);
      resolve({ ok: false, code: 'corrupt' });
    });
  });
  await worker.terminate();
  if (!result.ok) {
    const messages: Record<NonNullable<PdfResult['code']>, string> = {
      bomb: 'The PDF expands to an unsafe size when decompressed',
      encrypted: 'The PDF is password protected',
      corrupt: 'The PDF could not be read',
      pages: `The PDF has more than ${String(maxPages)} pages`,
      chars: 'The PDF contains too much text; split it into smaller files',
    };
    throw new FileRejectedError('FILE_UNREADABLE', messages[result.code ?? 'corrupt']);
  }
  const text = normaliseText(result.text ?? '');
  if (!text) {
    throw new FileRejectedError(
      'FILE_UNREADABLE',
      'The PDF has no extractable text (scanned images are not supported)',
    );
  }
  return { text, title: result.title ?? null };
}
