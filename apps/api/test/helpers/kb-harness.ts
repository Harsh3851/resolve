import { deflateSync } from 'node:zlib';
import { LocalEmbeddings } from '../../src/modules/kb/embeddings/local.js';
import { defaultModelCacheDir } from '../../src/modules/kb/embeddings/model-files.js';
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  EmbeddingUnavailableError,
  guardVectors,
  type EmbeddingProvider,
  type EmbedOptions,
} from '../../src/modules/kb/embeddings/provider.js';

/**
 * The real local model (transformers.js, bge-small-en-v1.5 q8) shared by a test file. Files are
 * cached under EMBEDDINGS_MODEL_CACHE or ~/.cache/resolve/models; after the first download no
 * network is needed.
 */
export function localEmbeddings(): LocalEmbeddings {
  return new LocalEmbeddings({
    cacheDir: process.env['EMBEDDINGS_MODEL_CACHE'] ?? defaultModelCacheDir(),
  });
}

/** Wraps a provider: counts embedded texts and can be switched to fail. */
export class ControlledEmbeddings implements EmbeddingProvider {
  readonly name: string;
  readonly model: string;
  readonly dimensions: number;
  texts = 0;
  calls = 0;
  received: string[] = [];
  failWith: Error | null = null;
  delayMs = 0;

  constructor(private readonly inner: EmbeddingProvider) {
    this.name = `controlled(${inner.name})`;
    this.model = inner.model;
    this.dimensions = inner.dimensions;
  }

  async embed(texts: readonly string[], opts: EmbedOptions): Promise<Float32Array[]> {
    this.calls++;
    this.texts += texts.length;
    this.received.push(...texts);
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.failWith) throw this.failWith;
    return this.inner.embed(texts, opts);
  }

  circuitState() {
    return this.inner.circuitState();
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

/**
 * Deterministic bag-of-words embeddings (hashed tokens) for tests that exercise plumbing, not
 * semantics: same model id and dimensions as the real provider, so the guards apply.
 */
export class HashEmbeddings implements EmbeddingProvider {
  readonly name = 'hash';
  readonly model = EMBEDDING_MODEL;
  readonly dimensions = EMBEDDING_DIMENSIONS;

  embed(texts: readonly string[]): Promise<Float32Array[]> {
    return Promise.resolve(
      guardVectors(
        texts.map((t) => {
          const v = new Float32Array(EMBEDDING_DIMENSIONS);
          for (const w of t.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
            let h = 2166136261;
            for (let i = 0; i < w.length; i++) h = Math.imul(h ^ w.charCodeAt(i), 16777619);
            v[(h >>> 0) % EMBEDDING_DIMENSIONS] = (v[(h >>> 0) % EMBEDDING_DIMENSIONS] ?? 0) + 1;
          }
          v[0] = (v[0] ?? 0) + 0.01;
          return v;
        }),
        texts.length,
        EMBEDDING_DIMENSIONS,
      ),
    );
  }

  circuitState() {
    return 'closed' as const;
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

export const unavailable = () => new EmbeddingUnavailableError('provider down (test)');

/** Escapes text for a PDF literal string. */
function pdfString(s: string): string {
  return `(${s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')})`;
}

/**
 * Builds a small valid PDF (Helvetica text, one page per entry of `pages`). Each line is
 * `{ text, size }`; larger sizes are detected as headings by the extractor. The content stream
 * is Flate-compressed like real-world PDFs. `extraStream` appends an unreferenced compressed
 * stream (used to plant a decompression bomb).
 */
export function makePdf(
  pages: { text: string; size?: number }[][],
  opts: { extraStream?: Buffer; title?: string } = {},
): Buffer {
  const objects: Buffer[] = [];
  const add = (body: string | Buffer) => {
    objects.push(typeof body === 'string' ? Buffer.from(body, 'latin1') : body);
    return objects.length;
  };
  const stream = (data: Buffer, compress = true) => {
    const payload = compress ? deflateSync(data) : data;
    return Buffer.concat([
      Buffer.from(
        `<< /Length ${String(payload.length)}${compress ? ' /Filter /FlateDecode' : ''} >>\nstream\n`,
        'latin1',
      ),
      payload,
      Buffer.from('\nendstream', 'latin1'),
    ]);
  };
  const catalog = add('<< /Type /Catalog /Pages 2 0 R >>');
  const pagesId = add('PLACEHOLDER');
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pageIds: number[] = [];
  for (const lines of pages) {
    let y = 760;
    const ops = lines
      .map((l) => {
        const size = l.size ?? 11;
        y -= size + 8;
        return `BT /F1 ${String(size)} Tf 72 ${String(y)} Td ${pdfString(l.text)} Tj ET`;
      })
      .join('\n');
    const content = add(stream(Buffer.from(ops, 'latin1')));
    pageIds.push(
      add(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${String(font)} 0 R >> >> /Contents ${String(content)} 0 R >>`,
      ),
    );
  }
  objects[pagesId - 1] = Buffer.from(
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${String(id)} 0 R`).join(' ')}] /Count ${String(pageIds.length)} >>`,
    'latin1',
  );
  let info: number | undefined;
  if (opts.title) info = add(`<< /Title ${pdfString(opts.title)} >>`);
  if (opts.extraStream) {
    add(
      Buffer.concat([
        Buffer.from(
          `<< /Length ${String(opts.extraStream.length)} /Filter /FlateDecode >>\nstream\n`,
          'latin1',
        ),
        opts.extraStream,
        Buffer.from('\nendstream', 'latin1'),
      ]),
    );
  }
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  const offsets: number[] = [];
  let pos = parts[0]?.length ?? 0;
  objects.forEach((body, i) => {
    offsets.push(pos);
    const obj = Buffer.concat([
      Buffer.from(`${String(i + 1)} 0 obj\n`, 'latin1'),
      body,
      Buffer.from('\nendobj\n', 'latin1'),
    ]);
    parts.push(obj);
    pos += obj.length;
  });
  const xref = [
    'xref',
    `0 ${String(objects.length + 1)}`,
    '0000000000 65535 f ',
    ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n `),
    'trailer',
    `<< /Size ${String(objects.length + 1)} /Root ${String(catalog)} 0 R${info ? ` /Info ${String(info)} 0 R` : ''} >>`,
    'startxref',
    String(pos),
    '%%EOF',
  ].join('\n');
  parts.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(parts);
}

/** A one-page PDF whose content stream is `payload` with the given raw `/Filter` value. */
export function pdfWithContent(payload: Buffer, filter: string): Buffer {
  const objs: Buffer[] = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1'),
    Buffer.from('<< /Type /Pages /Kids [4 0 R] /Count 1 >>', 'latin1'),
    Buffer.concat([
      Buffer.from(`<< /Length ${String(payload.length)} /Filter ${filter} >>\nstream\n`, 'latin1'),
      payload,
      Buffer.from('\nendstream', 'latin1'),
    ]),
    Buffer.from(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 3 0 R >>',
      'latin1',
    ),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', 'latin1'),
  ];
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets: number[] = [];
  let pos = parts[0]?.length ?? 0;
  objs.forEach((b, i) => {
    offsets.push(pos);
    const o = Buffer.concat([
      Buffer.from(`${String(i + 1)} 0 obj\n`),
      b,
      Buffer.from('\nendobj\n'),
    ]);
    parts.push(o);
    pos += o.length;
  });
  parts.push(
    Buffer.from(
      [
        'xref',
        `0 ${String(objs.length + 1)}`,
        '0000000000 65535 f ',
        ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n `),
        'trailer',
        `<< /Size ${String(objs.length + 1)} /Root 1 0 R >>`,
        'startxref',
        String(pos),
        '%%EOF',
      ].join('\n'),
    ),
  );
  return Buffer.concat(parts);
}
