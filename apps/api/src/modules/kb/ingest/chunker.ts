import { createHash } from 'node:crypto';

/**
 * Heading-aware, token-budgeted chunking (ARCHITECTURE section 10).
 *
 * Parameters (measured against the bge-small WordPiece tokenizer in the chunker tests):
 * - `targetTokens` 350 per chunk INCLUDING the context line (title > headings) that is embedded
 *   with it, well under the model's 512-token window, so nothing is silently truncated;
 * - `overlapRatio` 0.15: a new chunk inside the same section repeats the last ~15 % of the
 *   previous one (whole sentences when possible), so an answer that straddles a boundary is
 *   still retrievable from one chunk;
 * - sections never share a chunk: each heading starts a new chunk and carries its heading path
 *   (`Billing > Refunds`) and a GitHub-style anchor for citations;
 * - fenced code blocks are kept whole unless they alone exceed the budget.
 */
export interface ChunkingOptions {
  targetTokens?: number;
  overlapRatio?: number;
  /** Hard cap on chunks per document (default 5 000); larger documents are rejected. */
  maxChunks?: number;
}

export interface Chunk {
  ord: number;
  headingPath: string[];
  anchor: string | null;
  /** "Title > Heading > Subheading": embedded with the text, shown in citations. */
  context: string;
  text: string;
  /** Estimated tokens of `context + text` (an upper bound of the real WordPiece count). */
  tokenCount: number;
  /** sha256 of what is embedded; unchanged chunks keep their vectors on re-index. */
  hash: string;
}

export class DocumentTooLargeError extends Error {
  constructor(max: number) {
    super(`The document produces more than ${String(max)} chunks; split it into smaller documents`);
    this.name = 'DocumentTooLargeError';
  }
}

export const CHUNKING_DEFAULTS = { targetTokens: 350, overlapRatio: 0.15, maxChunks: 5_000 };

const WORD = /[\p{L}\p{M}\p{N}]+|[^\s\p{L}\p{M}\p{N}]/gu;
const CJK =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;

/**
 * Upper-bound estimate of BERT WordPiece tokens without loading a tokenizer: punctuation and
 * symbols are one token each, CJK/Thai characters one each, digits split every 3 characters,
 * other words roughly every 6 characters (common English words are a single token).
 */
export function estimateTokens(text: string): number {
  let n = 0;
  for (const m of text.matchAll(WORD)) {
    const w = m[0];
    if (w.length === 1) {
      n += 1;
    } else if (CJK.test(w)) {
      n += Array.from(w).length;
    } else if (/^\p{N}+$/u.test(w)) {
      n += Math.ceil(w.length / 3);
    } else {
      // Common words are one token; long unbroken strings (ids, base64, gibberish) split into
      // many short WordPiece pieces, so they are estimated pessimistically.
      const len = Array.from(w).length;
      n += len <= 12 ? Math.ceil(len / 6) : Math.ceil(len / 2);
    }
  }
  return n;
}

/** GitHub-style heading slug: lower case, punctuation removed, spaces to dashes. */
export function slugify(heading: string): string {
  return heading
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 80);
}

interface Section {
  headingPath: string[];
  anchor: string | null;
  lines: string[];
}

const ATX = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const FENCE = /^ {0,3}(```|~~~)/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;

function parseSections(body: string): Section[] {
  const sections: Section[] = [];
  const stack: { level: number; text: string }[] = [];
  const anchors = new Map<string, number>();
  let current: Section = { headingPath: [], anchor: null, lines: [] };
  let fence: string | null = null;

  const open = (level: number, rawText: string) => {
    const text = rawText.replace(/[*_`]/g, '').trim();
    if (!text) return;
    while (stack.length > 0 && (stack.at(-1)?.level ?? 0) >= level) stack.pop();
    stack.push({ level, text });
    let anchor = slugify(text);
    const seen = anchors.get(anchor) ?? 0;
    anchors.set(anchor, seen + 1);
    if (seen > 0) anchor = `${anchor}-${String(seen)}`;
    sections.push(current);
    current = { headingPath: stack.map((h) => h.text), anchor: anchor || null, lines: [] };
  };

  const lines = body.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const f = FENCE.exec(line);
    if (fence) {
      current.lines.push(line);
      if (f?.[1] === fence) fence = null;
      continue;
    }
    if (f?.[1]) {
      fence = f[1];
      current.lines.push(line);
      continue;
    }
    // Headings are short; long lines are never tested against the heading patterns (linear).
    const atx = line.length <= 1_000 ? ATX.exec(line) : null;
    if (atx?.[1] && atx[2]) {
      open(atx[1].length, atx[2]);
      continue;
    }
    const next = lines[i + 1];
    const prevBlank = i === 0 || (lines[i - 1] ?? '').trim() === '';
    if (
      next !== undefined &&
      line.length <= 1_000 &&
      line.trim() !== '' &&
      prevBlank &&
      SETEXT.exec(next) &&
      !/^\s*([-*+]|\d+[.)])\s/.test(line)
    ) {
      open(next.trim().startsWith('=') ? 1 : 2, line);
      i++;
      continue;
    }
    current.lines.push(line);
  }
  sections.push(current);
  return sections;
}

/** Splits section text into blocks (paragraphs, list runs, whole fenced code blocks). */
function blocks(lines: string[]): string[] {
  const out: string[] = [];
  let buf: string[] = [];
  let fence: string | null = null;
  const flush = () => {
    const text = buf.join('\n').trim();
    if (text) out.push(text);
    buf = [];
  };
  for (const line of lines) {
    const f = FENCE.exec(line);
    if (fence) {
      buf.push(line);
      if (f?.[1] === fence) {
        fence = null;
        flush();
      }
      continue;
    }
    if (f?.[1]) {
      flush();
      fence = f[1];
      buf.push(line);
      continue;
    }
    if (line.trim() === '') flush();
    else buf.push(line);
  }
  flush();
  return out;
}

/** Sentence-ish units: split after . ! ? and on line breaks; then words; then characters. */
function splitToFit(text: string, budget: number): string[] {
  if (estimateTokens(text) <= budget) return [text];
  const sentences = text
    .split(/(?<=[.!?。！？])\s+|\n+/u)
    .map((s) => s.trim())
    .filter(Boolean);
  const out: string[] = [];
  for (const s of sentences) {
    if (estimateTokens(s) <= budget) {
      out.push(s);
      continue;
    }
    let piece: string[] = [];
    let tokens = 0;
    for (const word of s.split(/\s+/)) {
      const t = estimateTokens(word);
      if (t > budget) {
        // A single "word" larger than the budget (no spaces, e.g. CJK text or a long token).
        if (piece.length) out.push(piece.join(' '));
        piece = [];
        tokens = 0;
        // Linear hard split (review H3): every code point estimates to at most one token, so
        // slices of `budget` code points always fit; no re-scan of a growing buffer.
        const chars = Array.from(word);
        for (let i = 0; i < chars.length; i += budget)
          out.push(chars.slice(i, i + budget).join(''));
        continue;
      }
      if (tokens + t > budget && piece.length) {
        out.push(piece.join(' '));
        piece = [];
        tokens = 0;
      }
      piece.push(word);
      tokens += t;
    }
    if (piece.length) out.push(piece.join(' '));
  }
  return out;
}

/** The last units of a chunk worth at most `budget` tokens (whole units, else trailing words). */
function overlapTail<U extends { text: string }>(units: U[], budget: number): U[] {
  const tail: U[] = [];
  let tokens = 0;
  for (let i = units.length - 1; i >= 0; i--) {
    const u = units[i];
    if (!u) break;
    const t = estimateTokens(u.text);
    if (tokens + t > budget) {
      if (tail.length === 0) {
        const words = u.text.split(/\s+/);
        const picked: string[] = [];
        let wt = 0;
        for (let j = words.length - 1; j >= 0; j--) {
          const w = words[j] ?? '';
          const n = estimateTokens(w);
          if (wt + n > budget) break;
          picked.unshift(w);
          wt += n;
        }
        if (picked.length) tail.unshift({ ...u, text: picked.join(' ') });
      }
      break;
    }
    tail.unshift(u);
    tokens += t;
  }
  return tail;
}

export function hashChunk(context: string, text: string): string {
  return createHash('sha256').update(context).update('\n\n').update(text).digest('hex');
}

/** Chunks a document (normalised markdown) into embeddable passages. */
export function chunkDocument(
  input: { title: string; body: string },
  options: ChunkingOptions = {},
): Chunk[] {
  const target = options.targetTokens ?? CHUNKING_DEFAULTS.targetTokens;
  const overlapRatio = options.overlapRatio ?? CHUNKING_DEFAULTS.overlapRatio;
  const maxChunks = options.maxChunks ?? CHUNKING_DEFAULTS.maxChunks;
  const title = input.title.trim();
  const chunks: Chunk[] = [];

  for (const section of parseSections(input.body)) {
    const sectionBlocks = blocks(section.lines);
    if (sectionBlocks.length === 0) continue;
    const contextParts = [title, ...section.headingPath].filter(Boolean);
    // Repeated title-as-first-heading is common ("# Refunds" in a doc titled "Refunds").
    if (
      contextParts.length > 1 &&
      contextParts[0]?.toLowerCase() === contextParts[1]?.toLowerCase()
    ) {
      contextParts.splice(1, 1);
    }
    const context = contextParts.join(' > ');
    const budget = Math.max(64, target - estimateTokens(context) - 2);
    const overlap = Math.floor(budget * overlapRatio);

    // Units keep the index of their block: pieces of one paragraph are re-joined with a space,
    // different blocks with a blank line.
    const units = sectionBlocks.flatMap((b, block) =>
      splitToFit(b, budget).map((text) => ({ text, block })),
    );
    const join = (us: { text: string; block: number }[]) =>
      us
        .map((u, i) => (i === 0 ? '' : us[i - 1]?.block === u.block ? ' ' : '\n\n') + u.text)
        .join('');
    let current: { text: string; block: number }[] = [];
    let tokens = 0;
    let fresh = 0; // units in `current` that are not overlap

    const emit = () => {
      if (fresh === 0) return;
      const text = join(current);
      if (chunks.length >= maxChunks) throw new DocumentTooLargeError(maxChunks);
      chunks.push({
        ord: chunks.length,
        headingPath: section.headingPath,
        anchor: section.anchor,
        context,
        text,
        tokenCount: estimateTokens(context) + estimateTokens(text) + 2,
        hash: hashChunk(context, text),
      });
    };

    for (const unit of units) {
      const t = estimateTokens(unit.text);
      if (tokens + t > budget && fresh > 0) {
        emit();
        current = overlapTail(current, overlap);
        tokens = current.reduce((n, u) => n + estimateTokens(u.text), 0);
        fresh = 0;
        if (tokens + t > budget) {
          current = [];
          tokens = 0;
        }
      }
      current.push(unit);
      tokens += t;
      fresh++;
    }
    emit();
  }
  return chunks;
}
