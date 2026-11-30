import { extname } from 'node:path';
import { KB_UPLOAD_TYPES, type KbSourceType } from '@resolve/shared';
import { htmlToMarkdown, normaliseText } from './normalise.js';
import { extractPdfText, PdfRejectedError, type PdfLimits } from './pdf.js';
import { markdownSanitiser, MarkdownTooComplexError } from './safe-markdown.js';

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
  /** Sanitised HTML render of `body`. */
  html: string;
  /** Title found in the content (HTML <title>/<h1>, PDF metadata, first markdown heading). */
  title: string | null;
}

export type ExtractLimits = PdfLimits;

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
  // Line by line, short lines only: no backtracking over long inputs.
  for (const line of markdown.split('\n', 2_000)) {
    if (line.length > 300 || !line.startsWith('#')) continue;
    const m = /^#{1,6}[ \t]+(.*)$/.exec(line);
    if (m?.[1]) return m[1].replace(/[ \t#]+$/, '').trim() || null;
  }
  return null;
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

/** Validates and converts an upload into sanitised markdown (plus its sanitised HTML render). */
export async function extractDocument(
  file: UploadedFile,
  limits: ExtractLimits = {},
  /** Tenant key for the sanitiser's per-workspace concurrency limit. */
  workspaceKey?: string,
): Promise<ExtractedDocument> {
  const maxChars = limits.maxChars ?? 1_000_000;
  const sourceType = detectSourceType(file);
  let text: string;
  let title: string | null = null;
  switch (sourceType) {
    case 'markdown':
    case 'text':
      // Plain text is rendered as markdown too, so it is sanitised the same way.
      text = normaliseText(decodeUtf8(file.bytes));
      break;
    case 'html': {
      const converted = htmlToMarkdown(decodeUtf8(file.bytes));
      text = converted.text;
      title = converted.title;
      break;
    }
    case 'pdf': {
      try {
        const pdf = await extractPdfText(file.bytes, limits);
        text = normaliseText(pdf.text);
        title = pdf.title;
      } catch (err) {
        if (err instanceof PdfRejectedError)
          throw new FileRejectedError('FILE_UNREADABLE', err.message);
        throw err;
      }
      if (!text) {
        throw new FileRejectedError(
          'FILE_UNREADABLE',
          'The PDF has no extractable text (scanned images are not supported)',
        );
      }
      break;
    }
  }
  capChars(text, maxChars);
  let safe;
  try {
    safe = await markdownSanitiser.sanitise(text, workspaceKey);
  } catch (err) {
    if (err instanceof MarkdownTooComplexError)
      throw new FileRejectedError('FILE_UNREADABLE', err.message);
    throw err;
  }
  if (sourceType === 'markdown') title = firstHeading(safe.markdown);
  return { sourceType, body: safe.markdown, html: safe.html, title };
}
