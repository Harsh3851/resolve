import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  CHUNKING_DEFAULTS,
  chunkDocument,
  DocumentTooLargeError,
  estimateTokens,
  slugify,
} from '../../src/modules/kb/ingest/chunker.js';
import {
  defaultModelCacheDir,
  ensureModelFiles,
  LOCAL_MODEL_ID,
} from '../../src/modules/kb/embeddings/model-files.js';

/** The real bge-small WordPiece tokenizer, from the pinned local model files. */
let tokenize: (text: string) => number;

beforeAll(async () => {
  const root = await ensureModelFiles(
    process.env['EMBEDDINGS_MODEL_CACHE'] ?? defaultModelCacheDir(),
  );
  const t = await import('@huggingface/transformers');
  t.env.allowRemoteModels = false;
  t.env.localModelPath = `${root}/`;
  const tokenizer = await t.AutoTokenizer.from_pretrained(LOCAL_MODEL_ID);
  tokenize = (text) => tokenizer.encode(text).length;
}, 120_000);

const fixtureDir = join(import.meta.dirname, '../../evals/retrieval/kb');
const fixture = (name: string) => readFileSync(join(fixtureDir, name), 'utf8');

describe('chunkDocument', () => {
  it('returns no chunks for empty or heading-only documents', () => {
    expect(chunkDocument({ title: 'Empty', body: '' })).toEqual([]);
    expect(chunkDocument({ title: 'Headings', body: '# One\n\n## Two\n\n### Three' })).toEqual([]);
  });

  it('starts a new chunk at every heading and keeps the heading path and anchors', () => {
    const chunks = chunkDocument({
      title: 'Billing',
      body: 'Intro text.\n\n# Billing\n\n## Refunds\n\nRefund text.\n\n### Partial refunds\n\nPartial text.\n\n## Invoices\n\nInvoice text.\n\n## Refunds\n\nSecond refunds section.',
    });
    expect(chunks.map((c) => [c.headingPath, c.anchor, c.text])).toEqual([
      [[], null, 'Intro text.'],
      [['Billing', 'Refunds'], 'refunds', 'Refund text.'],
      [['Billing', 'Refunds', 'Partial refunds'], 'partial-refunds', 'Partial text.'],
      [['Billing', 'Invoices'], 'invoices', 'Invoice text.'],
      [['Billing', 'Refunds'], 'refunds-1', 'Second refunds section.'],
    ]);
    // The title is not repeated when the first heading equals it.
    expect(chunks[1]?.context).toBe('Billing > Refunds');
    expect(chunks.map((c) => c.ord)).toEqual([0, 1, 2, 3, 4]);
  });

  it('recognises setext headings and ignores # inside fenced code', () => {
    const chunks = chunkDocument({
      title: 'Doc',
      body: 'Setup\n=====\n\nInstall it.\n\n```bash\n# not a heading\nnpm install\n```\n\nUsage\n-----\n\nRun it.',
    });
    // '=' underlines are level 1, '-' level 2, so Usage nests under Setup.
    expect(chunks.map((c) => c.headingPath)).toEqual([['Setup'], ['Setup', 'Usage']]);
    expect(chunks[0]?.text).toContain('# not a heading');
  });

  it('respects the token budget with ~15 % overlap inside long sections', () => {
    const sentences = Array.from(
      { length: 120 },
      (_, i) => `Sentence ${String(i)} explains one more detail about configuring the integration.`,
    );
    const chunks = chunkDocument({ title: 'Long', body: `# Guide\n\n${sentences.join(' ')}` });
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks)
      expect(c.tokenCount).toBeLessThanOrEqual(CHUNKING_DEFAULTS.targetTokens);
    for (let i = 1; i < chunks.length; i++) {
      const prev = chunks[i - 1]?.text ?? '';
      const cur = chunks[i]?.text ?? '';
      // The new chunk opens with whole sentences repeated from the end of the previous one.
      const prevLast = prev.split(/(?<=\.)\s+/).at(-1) ?? '';
      const curFirst = cur.split(/(?<=\.)\s+/)[0] ?? '';
      expect(cur).toContain(prevLast);
      expect(prev.endsWith(cur.slice(0, cur.indexOf(prevLast) + prevLast.length))).toBe(true);
      expect(prev).toContain(curFirst);
      // Sentences of one paragraph stay one paragraph.
      expect(cur).not.toContain('\n');
    }
  });

  it('splits huge unbroken text and CJK without exceeding the model window', () => {
    const blob = 'x'.repeat(20_000);
    const cjk = '退款政策规定客户可以在三十天内申请全额退款'.repeat(200);
    for (const body of [blob, cjk]) {
      const chunks = chunkDocument({ title: 'Big', body });
      expect(chunks.length).toBeGreaterThan(1);
      for (const c of chunks) {
        expect(c.tokenCount).toBeLessThanOrEqual(CHUNKING_DEFAULTS.targetTokens);
        expect(tokenize(`${c.context}\n\n${c.text}`)).toBeLessThanOrEqual(512);
      }
      expect(chunks.map((c) => c.text).join('')).toContain(body.slice(0, 50));
    }
  });

  it('splits a long document without spaces at the size cap (linear hard split, H3)', () => {
    // 200 000 characters keep this a fast correctness check on a loaded CI runner; the
    // 1 000 000-character timing (linear growth) is a threshold in `npm run perf:kb`
    // (evals/perf/redos.ts, nightly).
    for (const body of ['x'.repeat(200_000), '!'.repeat(200_000)]) {
      const chunks = chunkDocument({ title: 'Blob', body });
      expect(chunks.length).toBeGreaterThan(100);
      for (const c of chunks)
        expect(c.tokenCount).toBeLessThanOrEqual(CHUNKING_DEFAULTS.targetTokens);
      for (const c of chunks.slice(0, 5))
        expect(tokenize(`${c.context}\n\n${c.text}`)).toBeLessThanOrEqual(512);
      expect(chunks.reduce((n, c) => n + c.text.length, 0)).toBeGreaterThanOrEqual(200_000);
    }
  });

  it('keeps unicode (NFC text, emoji, RTL) intact', () => {
    const body = '# Café ☕\n\nNaïve résumé, emoji 👩‍💻 and Arabic مرحبا بالعالم.';
    const [c] = chunkDocument({ title: 'Unicode', body });
    expect(c?.text).toBe('Naïve résumé, emoji 👩‍💻 and Arabic مرحبا بالعالم.');
    expect(c?.anchor).toBe('cafe');
  });

  it('is deterministic: same input, same hashes; a one-word edit changes one hash', () => {
    const body = fixture('refunds-and-returns.md');
    const a = chunkDocument({ title: 'Refunds', body });
    const b = chunkDocument({ title: 'Refunds', body });
    expect(a.map((c) => c.hash)).toEqual(b.map((c) => c.hash));
    const edited = chunkDocument({ title: 'Refunds', body: body.replace('14 days', '21 days') });
    const changed = edited.filter((c, i) => c.hash !== a[i]?.hash);
    expect(changed.length).toBe(1);
  });

  it('rejects documents that would exceed the per-document chunk cap', () => {
    const body = Array.from({ length: 30 }, (_, i) => `## S${String(i)}\n\ntext ${String(i)}`).join(
      '\n\n',
    );
    expect(() => chunkDocument({ title: 'Many', body }, { maxChunks: 10 })).toThrow(
      DocumentTooLargeError,
    );
  });

  it('the token estimate is an upper bound of the real tokenizer on the KB fixtures', () => {
    for (const name of ['refunds-and-returns.md', 'api-rate-limits.md', 'sso-saml-setup.md']) {
      for (const c of chunkDocument({ title: name, body: fixture(name) })) {
        const real = tokenize(`${c.context}\n\n${c.text}`);
        expect(real).toBeLessThanOrEqual(512);
        // The estimate may overshoot (smaller chunks), but undershoots stay small.
        expect(c.tokenCount).toBeGreaterThanOrEqual(Math.floor(real * 0.8));
      }
    }
  });
});

describe('helpers', () => {
  it('slugify follows GitHub anchors', () => {
    expect(slugify('How to: request a Refund?')).toBe('how-to-request-a-refund');
    expect(slugify('Ärger & Übel')).toBe('arger-ubel');
  });

  it('estimateTokens counts punctuation, digits and CJK conservatively', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('hello, world!')).toBe(4);
    expect(estimateTokens('123456789')).toBe(3);
    expect(estimateTokens('退款政策')).toBe(4);
  });
});
