/**
 * Reciprocal rank fusion (Cormack et al., 2009): score = sum over lists of 1 / (K + rank).
 * Rank-based, so it needs no calibration between cosine similarity and BM25-style text scores;
 * K = 60 is the standard constant that damps the influence of any single list's top ranks.
 */
export const RRF_K = 60;
/**
 * Weight of the lexical list relative to the vector list (weighted RRF). Measured on the
 * retrieval eval: plain RRF (1.0) lets weaker `$text` ranks pull good vector hits down
 * (MRR 0.961, R@1 0.883); 0.3 keeps the lexical rescue for exact terms (R@3 1.0 vs 0.989 for
 * vector only) without that cost (MRR 0.989, R@1 0.926).
 */
export const TEXT_WEIGHT = 0.3;

export interface Candidate {
  chunkId: string;
  documentId: string;
  vectorRank: number | null;
  textRank: number | null;
  similarity: number | null;
  textScore: number | null;
  fused: number;
}

export function fuse(
  vector: readonly { chunkId: string; documentId: string; score: number }[],
  text: readonly { chunkId: string; documentId: string; score: number }[],
  opts: { k?: number; textWeight?: number } = {},
): Candidate[] {
  const k = opts.k ?? RRF_K;
  const textWeight = opts.textWeight ?? TEXT_WEIGHT;
  const byChunk = new Map<string, Candidate>();
  const get = (chunkId: string, documentId: string) => {
    let c = byChunk.get(chunkId);
    if (!c) {
      c = {
        chunkId,
        documentId,
        vectorRank: null,
        textRank: null,
        similarity: null,
        textScore: null,
        fused: 0,
      };
      byChunk.set(chunkId, c);
    }
    return c;
  };
  vector.forEach((h, i) => {
    const c = get(h.chunkId, h.documentId);
    c.vectorRank = i + 1;
    c.similarity = h.score;
    c.fused += 1 / (k + i + 1);
  });
  text.forEach((h, i) => {
    const c = get(h.chunkId, h.documentId);
    c.textRank = i + 1;
    c.textScore = h.score;
    c.fused += textWeight / (k + i + 1);
  });
  return [...byChunk.values()].sort(
    (a, b) => b.fused - a.fused || (b.similarity ?? -1) - (a.similarity ?? -1),
  );
}

/** Plain-text excerpt without markdown syntax, cut at a word boundary. */
export function snippet(text: string, max = 280): string {
  const plain = text
    .replace(/```[a-z0-9]*\n?/gi, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/[*_`~>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= max) return plain;
  const cut = plain.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
